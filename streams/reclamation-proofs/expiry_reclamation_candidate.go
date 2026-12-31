package store

// Proof-only absolute-expiry store worker, compiled only in disposable Go tests.
// No production scheduler, config, or filesystem-wide orphan scan.
import (
 "encoding/hex"
 "encoding/json"
 "errors"
 "fmt"
 "io"
 "net/url"
 "os"
 "path/filepath"
 "strconv"
 "strings"
 "sync"
 "time"

 "go.etcd.io/bbolt"
)

var proofIntentBucket = []byte("papel-expiry-intents-v1")
type proofIntent struct { Path string; Dir string }
type proofReclaimer struct {
 fs *FileStore
 mu sync.Mutex
 cursor string
 // Disposable fault injection: before transaction commit, after durable
 // intent/cache publication, and after physical removal before intent ack.
 beforeCommit func() error
 afterCommit func()
 afterSegmentRemove func()
 afterRemove func()
}
type proofSweep struct { Scanned, Committed, Drained int }

func proofValidGeneration(path, dir string) bool {
 if path == "" || filepath.Base(dir) != dir || dir == "." || dir == ".." { return false }
 prefix:=url.PathEscape(path)+"~"
 if !strings.HasPrefix(dir,prefix) { return false }
 parts:=strings.Split(strings.TrimPrefix(dir,prefix),"~")
 if len(parts)!=2 || len(parts[1])!=8 {return false}
 stamp,err:=strconv.ParseInt(parts[0],10,64)
 if err!=nil || stamp<=0 {return false}
 _,err=hex.DecodeString(parts[1]);return err==nil
}
func proofExpired(meta *StreamMetadata, now time.Time) bool {
 return meta!=nil && meta.TTLSeconds==nil && meta.ExpiresAt!=nil &&
  !meta.ExpiresAt.After(now) && meta.RefCount==0
}
func proofDecode(b *bbolt.Bucket,path string)(bboltMetadata,error){
 var m bboltMetadata
 raw:=b.Get([]byte(path))
 if raw==nil{return m,ErrStreamNotFound}
 if err:=json.Unmarshal(raw,&m);err!=nil{return m,err}
 if m.Path!=path{return m,fmt.Errorf("metadata key mismatch")}
 return m,nil
}
func (r *proofReclaimer) commit(path string, now time.Time)(bool,error){
 fs:=r.fs
 fs.metaCacheMu.Lock()
 defer fs.metaCacheMu.Unlock()
 m:=fs.metaCache[path]
 if !proofExpired(m,now){return false,nil}
 dir:=fs.dirCache[path]
 if !proofValidGeneration(path,dir){return false,fmt.Errorf("invalid generation")}
 // Verify the actual generation directory and segment before removing its
 // metadata; never infer authority from arbitrary orphan paths.
 if err:=proofCheckGeneration(fs.dataDir,dir,false);err!=nil{return false,err}
 var parent *StreamMetadata
 if m.ForkedFrom!="" {
  parent=fs.metaCache[m.ForkedFrom]
  if parent==nil || parent.RefCount<1{return false,fmt.Errorf("invalid parent edge")}
 }
 db:=fs.metaStore
 db.mu.Lock()
 if db.closed {db.mu.Unlock();return false,fmt.Errorf("closed metadata store")}
 err:=db.db.Update(func(tx *bbolt.Tx)error{
  b:=tx.Bucket(metadataBucket)
  current,err:=proofDecode(b,path);if err!=nil{return err}
  if current.DirectoryName!=dir || current.RefCount!=0 || current.TTLSeconds!=nil ||
   current.ExpiresAt==nil || *current.ExpiresAt>now.Unix() ||
   *current.ExpiresAt!=m.ExpiresAt.Unix() || current.ForkedFrom!=m.ForkedFrom {
   return fmt.Errorf("expiry authority changed")
  }
  j,err:=tx.CreateBucketIfNotExists(proofIntentBucket);if err!=nil{return err}
  if j.Get([]byte(dir))!=nil{return fmt.Errorf("unexpected duplicate generation intent")}
  if parent!=nil {
   p,err:=proofDecode(b,m.ForkedFrom);if err!=nil{return err}
   if p.DirectoryName!=fs.dirCache[m.ForkedFrom] || p.RefCount!=parent.RefCount || p.RefCount<1{
    return fmt.Errorf("parent authority changed")
   }
   p.RefCount--
   raw,err:=json.Marshal(p);if err!=nil{return err}
   if err:=b.Put([]byte(p.Path),raw);err!=nil{return err}
  }
  record,err:=json.Marshal(proofIntent{Path:path,Dir:dir});if err!=nil{return err}
  if err:=j.Put([]byte(dir),record);err!=nil{return err}
  if err:=b.Delete([]byte(path));err!=nil{return err}
  if r.beforeCommit!=nil{return r.beforeCommit()}
  return nil
 })
 db.mu.Unlock()
 if err!=nil{return false,err}
 // Cache and writer pool are updated only after transaction commits, while
 // the same existing read/append/create mutex is still held.
 fs.writerPool.Remove(filepath.Join(fs.dataDir,"streams",dir,SegmentFileName))
 delete(fs.metaCache,path);delete(fs.dirCache,path)
 if parent!=nil{parent.RefCount--}
 fs.longPoll.notify(path)
 if r.afterCommit!=nil{r.afterCommit()}
 return true,nil
}
// Accept only the journal-authorized, validated generation. Never traverse a
// symlink or remove an unexpected file. Missing segment/dir is allowed only
// on replay of an already committed durable intent.
func proofCheckGeneration(root,dir string,replay bool)error{
 streamRoot:=filepath.Join(root,"streams")
 st,err:=os.Lstat(streamRoot)
 if err!=nil{return err}
 if !st.IsDir()||st.Mode()&os.ModeSymlink!=0{return fmt.Errorf("invalid streams directory")}
 p:=filepath.Join(streamRoot,dir)
 st,err=os.Lstat(p)
 if replay&&errors.Is(err,os.ErrNotExist){return nil}
 if err!=nil{return err}
 if !st.IsDir()||st.Mode()&os.ModeSymlink!=0{return fmt.Errorf("invalid generation directory")}
 // Read at most two entries: an expected stream has exactly one segment.
 f,err:=os.Open(p);if err!=nil{return err}
 entries,err:=f.ReadDir(2);closeErr:=f.Close()
 if err!=nil&&!errors.Is(err,io.EOF){return err}
 if closeErr!=nil{return closeErr}
 if len(entries)==0 && replay{return nil}
 if len(entries)!=1||entries[0].Name()!=SegmentFileName{return fmt.Errorf("unexpected generation contents")}
 st,err=os.Lstat(filepath.Join(p,SegmentFileName));if err!=nil{return err}
 if !st.Mode().IsRegular(){return fmt.Errorf("invalid segment file")}
 return nil
}
func (r *proofReclaimer) intents(limit int)([]proofIntent,error){
 db:=r.fs.metaStore
 db.mu.RLock();defer db.mu.RUnlock()
 if db.closed{return nil,fmt.Errorf("closed metadata store")}
 out:=make([]proofIntent,0,limit)
 err:=db.db.View(func(tx *bbolt.Tx)error{
  j:=tx.Bucket(proofIntentBucket);if j==nil{return nil}
  c:=j.Cursor()
  for k,v:=c.First();k!=nil&&len(out)<limit;k,v=c.Next(){
   var x proofIntent
   if err:=json.Unmarshal(v,&x);err!=nil{return err}
   if string(k)!=x.Dir||!proofValidGeneration(x.Path,x.Dir){return fmt.Errorf("invalid durable intent")}
   out=append(out,x)
  };return nil
 });return out,err
}
func (r *proofReclaimer) drain(x proofIntent)error{
 fs:=r.fs
 // Generation ownership validation under the normal cache lock; an unrelated
 // creation is permitted afterward and cannot reuse this directory identity.
 fs.metaCacheMu.Lock()
 if fs.dirCache[x.Path]==x.Dir{fs.metaCacheMu.Unlock();return fmt.Errorf("intent still live")}
 fs.metaCacheMu.Unlock()
 if !proofValidGeneration(x.Path,x.Dir){return fmt.Errorf("invalid durable intent")}
 if err:=proofCheckGeneration(fs.dataDir,x.Dir,true);err!=nil{return err}
 root:=filepath.Join(fs.dataDir,"streams")
 p:=filepath.Join(root,x.Dir)
 if err:=os.Remove(filepath.Join(p,SegmentFileName));err!=nil&&!errors.Is(err,os.ErrNotExist){return err}
 if r.afterSegmentRemove!=nil{r.afterSegmentRemove()}
 if err:=os.Remove(p);err!=nil&&!errors.Is(err,os.ErrNotExist){return err}
 // Ensure directory removal reaches stable storage before acknowledging.
 f,err:=os.Open(root);if err!=nil{return err}
 if err:=f.Sync();err!=nil{f.Close();return err};if err:=f.Close();err!=nil{return err}
 if r.afterRemove!=nil{r.afterRemove()}
 db:=fs.metaStore
 db.mu.Lock();defer db.mu.Unlock()
 if db.closed{return fmt.Errorf("closed metadata store")}
 return db.db.Update(func(tx *bbolt.Tx)error{
  j:=tx.Bucket(proofIntentBucket);if j==nil{return fmt.Errorf("missing journal")}
  v:=j.Get([]byte(x.Dir));if v==nil{return nil}
  var now proofIntent
  if err:=json.Unmarshal(v,&now);err!=nil{return err}
  if now!=x{return fmt.Errorf("intent changed")}
  return j.Delete([]byte(x.Dir))
 })
}
func (r *proofReclaimer) tick(now time.Time,pageLimit,deleteLimit int)(proofSweep,error){
 r.mu.Lock();defer r.mu.Unlock()
 var result proofSweep
 if pageLimit<1||pageLimit>256||deleteLimit<1||deleteLimit>pageLimit{return result,fmt.Errorf("invalid limits")}
 pending,err:=r.intents(deleteLimit);if err!=nil{return result,err}
 for _,x:=range pending{
  if err:=r.drain(x);err!=nil{return result,err};result.Drained++
 }
 if result.Drained==deleteLimit{return result,nil}
 paths,err:=r.fs.metaStore.ListPage(r.cursor,pageLimit);if err!=nil{return result,err}
 for _,path:=range paths{
  result.Scanned++
  r.cursor=path
  ok,err:=r.commit(path,now);if err!=nil{return result,err}
  if ok{result.Committed++}
  if result.Committed+result.Drained>=deleteLimit{return result,nil}
 }
 if len(paths)<pageLimit{r.cursor=""}
 return result,nil
}
