package store

import (
 "bytes"
 "errors"
 "fmt"
 "os"
 "os/exec"
 "path/filepath"
 "sync"
 "syscall"
 "testing"
 "time"

 "go.etcd.io/bbolt"
)

func proofAbsolute(t *testing.T,fs *FileStore,path string,expires time.Time,data []byte,fork string){
 t.Helper()
 _,_,err:=fs.Create(path,CreateOptions{ContentType:"text/plain",InitialData:data,ExpiresAt:&expires,ForkedFrom:fork})
 if err!=nil{t.Fatal(err)}
}
func proofRead(t *testing.T,fs *FileStore,path string,want []byte){
 t.Helper()
 m,_,err:=fs.Read(path,ZeroOffset)
 if err!=nil{t.Fatal(err)}
 var got []byte;for _,v:=range m{got=append(got,v.Data...)}
 if !bytes.Equal(got,want){t.Fatalf("%s: bytes differ got=%d want=%d",path,len(got),len(want))}
}
func proofPending(t *testing.T,r *proofReclaimer,n int){
 t.Helper()
 pending,err:=r.intents(256)
 if err!=nil||len(pending)!=n{t.Fatalf("intent count %d wanted %d: %v",len(pending),n,err)}
}
func proofConverge(t *testing.T,r *proofReclaimer,now time.Time,cycles int)(maxScan,maxWork,committed,drained int){
 t.Helper()
 for i:=0;i<cycles;i++{
  tick,err:=r.tick(now,16,4);if err!=nil{t.Fatal(err)}
  if tick.Scanned>16||tick.Committed+tick.Drained>4{t.Fatalf("unbounded tick: %#v",tick)}
  if tick.Scanned>maxScan{maxScan=tick.Scanned}
  if tick.Committed+tick.Drained>maxWork{maxWork=tick.Committed+tick.Drained}
  committed+=tick.Committed;drained+=tick.Drained
 };return
}
func TestPapelReclaimBoundedAndForkRetention(t *testing.T){
 dir:=t.TempDir()
 fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)}
 defer fs.Close()
 now:=time.Now().UTC().Truncate(time.Second)
 expired:=now.Add(2*time.Second);future:=now.Add(time.Hour)
 data:=bytes.Repeat([]byte("x"),64*1024)
 dirs:=make([]string,0,40)
 for i:=0;i<40;i++{
  p:=fmt.Sprintf("/expired/%03d",i)
  proofAbsolute(t,fs,p,expired,data,"")
  dirs=append(dirs,fs.dirCache[p])
 }
 proofAbsolute(t,fs,"/parent",expired,[]byte("parent"),"")
 proofAbsolute(t,fs,"/fork",future,[]byte("fork"),"/parent")
 proofAbsolute(t,fs,"/live",future,[]byte("live"),"")
 // TTL-only is deliberately excluded even after its nominal expiry.
 ttl:=int64(1)
 _,_,err=fs.Create("/ttl",CreateOptions{ContentType:"text/plain",InitialData:[]byte("ttl"),TTLSeconds:&ttl});if err!=nil{t.Fatal(err)}
 // Allow real absolute expiry to become effective for the store's own clock.
 time.Sleep(time.Until(expired)+100*time.Millisecond)
 if _,err:=fs.Get("/parent");!errors.Is(err,ErrStreamNotFound){t.Fatalf("parent expiry changed: %v",err)}
 if _,err:=fs.Get("/expired/000");!errors.Is(err,ErrStreamNotFound){t.Fatalf("leaf expiry changed: %v",err)}
 r:=&proofReclaimer{fs:fs}
 maxScan,maxWork,committed,drained:=proofConverge(t,r,time.Now(),40)
 if committed!=40||drained!=40{t.Fatalf("wrong work committed=%d drained=%d",committed,drained)}
 proofPending(t,r,0)
 for _,d:=range dirs{if _,err:=os.Stat(filepath.Join(dir,"streams",d));!errors.Is(err,os.ErrNotExist){t.Fatalf("not reclaimed %s: %v",d,err)}}
 if fs.metaStore.Has("/expired/000")||!fs.metaStore.Has("/ttl")||!fs.metaStore.Has("/parent"){t.Fatal("wrong metadata retention")}
 parent,_,err:=fs.metaStore.Get("/parent");if err!=nil||parent.RefCount!=1{t.Fatalf("parent refs: %v %v",parent,err)}
 proofRead(t,fs,"/fork",[]byte("parentfork"));proofRead(t,fs,"/live",[]byte("live"))
 if _,err:=fs.Get("/parent");!errors.Is(err,ErrStreamNotFound){t.Fatalf("parent status changed %v",err)}
 // Expiry of the child eventually makes its already expired parent eligible
 // without deleting the parent's bytes beforehand. Reconcile exact persisted
 // expiry in the disposable fixture (no runtime retention changes).
 fs.metaCacheMu.Lock()
 fs.metaCache["/fork"].ExpiresAt=&expired
 err=fs.metaStore.Put(fs.metaCache["/fork"],fs.dirCache["/fork"])
 fs.metaCacheMu.Unlock()
 if err!=nil{t.Fatal(err)}
 _,_,committed,drained=proofConverge(t,r,time.Now(),15)
 if committed!=2||drained!=2||fs.metaStore.Has("/parent")||fs.metaStore.Has("/fork"){t.Fatalf("child/parent expiry convergence %d/%d",committed,drained)}
 proofRead(t,fs,"/live",[]byte("live"))
 t.Logf("40 expired physical segments reclaimed (%d payload bytes), live/TTL/fork retained until own expiry, page max=%d, total work max=%d",40*len(data),maxScan,maxWork)
}
func TestPapelReclaimTransactionAndGeneration(t *testing.T){
 dir:=t.TempDir();fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)};defer fs.Close()
 now:=time.Now().UTC().Truncate(time.Second)
 expire:=now.Add(time.Second);future:=now.Add(time.Hour)
 proofAbsolute(t,fs,"/parent",future,[]byte("parent"),"")
 proofAbsolute(t,fs,"/child",expire,[]byte("old"),"/parent")
 old:=fs.dirCache["/child"]
 time.Sleep(time.Until(expire)+100*time.Millisecond)
 r:=&proofReclaimer{fs:fs,beforeCommit:func()error{return errors.New("fixture rollback")}}
 if ok,err:=r.commit("/child",time.Now());ok||err==nil{t.Fatalf("transaction should fail: %v %v",ok,err)}
 proofPending(t,r,0)
 p,_,err:=fs.metaStore.Get("/parent");if err!=nil||p.RefCount!=1||!fs.metaStore.Has("/child"){t.Fatal("transaction changed authorities")}
 r.beforeCommit=nil
 if ok,err:=r.commit("/child",time.Now());!ok||err!=nil{t.Fatalf("commit %v %v",ok,err)}
 proofPending(t,r,1)
 p,_,err=fs.metaStore.Get("/parent");if err!=nil||p.RefCount!=0||fs.metaStore.Has("/child"){t.Fatal("transaction not atomic")}
 // Recreate same path prior to physical drain; unique generation must survive.
 proofAbsolute(t,fs,"/child",future,[]byte("new"),"")
 if fs.dirCache["/child"]==old{t.Fatal("generation reused")}
 var wg sync.WaitGroup;results:=make(chan error,2)
 for i:=0;i<2;i++{wg.Add(1);go func(){defer wg.Done();_,err:=r.tick(time.Now(),16,4);results<-err}()}
 wg.Wait();close(results);for err:=range results{if err!=nil{t.Fatal(err)}}
 proofPending(t,r,0);proofRead(t,fs,"/child",[]byte("new"));proofRead(t,fs,"/parent",[]byte("parent"))
 if _,err:=os.Stat(filepath.Join(dir,"streams",old));!errors.Is(err,os.ErrNotExist){t.Fatal("old generation remains")}
 t.Log("injected atomic transaction rollback, parent decrement exactly once, same-path new generation and two worker callers safe")
}
func TestPapelReclaimReadPin(t *testing.T){
 dir:=t.TempDir();fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)};defer fs.Close()
 now:=time.Now().UTC().Truncate(time.Second)
 expire:=now.Add(2*time.Second);future:=now.Add(time.Hour)
 proofAbsolute(t,fs,"/parent",expire,[]byte("parent"),"")
 proofAbsolute(t,fs,"/fork",future,[]byte("fork"),"/parent")
 proofAbsolute(t,fs,"/leaf",expire,[]byte("leaf"),"")
 time.Sleep(time.Until(expire)+100*time.Millisecond)
 entered:=make(chan struct{});release:=make(chan struct{})
 fs.readPinnedHook=func(){close(entered);<-release}
 read:=make(chan error,1);go func(){m,_,err:=fs.Read("/fork",ZeroOffset);if err==nil&&(len(m)!=2||string(m[0].Data)!="parent"||string(m[1].Data)!="fork"){err=fmt.Errorf("wrong inherited data")};read<-err}()
 <-entered
 r:=&proofReclaimer{fs:fs}
 sweep:=make(chan error,1);go func(){_,err:=r.tick(time.Now(),16,4);sweep<-err}()
 select{case err:=<-sweep:close(release);t.Fatalf("sweep bypassed read pin: %v",err);case <-time.After(40*time.Millisecond):}
 close(release);if err:=<-read;err!=nil{t.Fatal(err)};if err:=<-sweep;err!=nil{t.Fatal(err)}
 fs.readPinnedHook=nil
 proofRead(t,fs,"/fork",[]byte("parentfork"))
 t.Log("actual fork chain read held store lock and concurrent sweep waited")
}
func TestPapelReclaimCrashHelper(t *testing.T){
 phase:=os.Getenv("PAPEL_GC_CRASH_PHASE")
 if phase==""{return}
 dir:=os.Getenv("PAPEL_GC_CRASH_DIR")
 fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)}
 r:=&proofReclaimer{fs:fs}
 switch phase{
 case "after-commit":
  r.afterCommit=func(){if err:=syscall.Kill(os.Getpid(),syscall.SIGKILL);err!=nil{panic(err)};select{}}
  _,err=r.commit("/old",time.Now())
 case "after-segment-remove":
  r.afterSegmentRemove=func(){if err:=syscall.Kill(os.Getpid(),syscall.SIGKILL);err!=nil{panic(err)};select{}}
  pending,e:=r.intents(1);if e!=nil||len(pending)!=1{t.Fatalf("intent: %v %v",pending,e)}
  err=r.drain(pending[0])
 case "after-remove":
  r.afterRemove=func(){if err:=syscall.Kill(os.Getpid(),syscall.SIGKILL);err!=nil{panic(err)};select{}}
  pending,e:=r.intents(1);if e!=nil||len(pending)!=1{t.Fatalf("intent: %v %v",pending,e)}
  err=r.drain(pending[0])
 default:t.Fatal("unknown phase")
 }
 t.Fatalf("expected abrupt process exit, got %v",err)
}
func TestPapelReclaimCrashReplay(t *testing.T){
 dir:=t.TempDir();fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)}
 now:=time.Now().UTC().Truncate(time.Second);expire:=now.Add(time.Second);future:=now.Add(time.Hour)
 proofAbsolute(t,fs,"/old",expire,[]byte("old"),"")
 old:=fs.dirCache["/old"]
 proofAbsolute(t,fs,"/live",future,[]byte("live"),"")
 if err:=fs.Close();err!=nil{t.Fatal(err)}
 time.Sleep(time.Until(expire)+100*time.Millisecond)
 run:=func(phase string){
  cmd:=exec.Command(os.Args[0],"-test.run=^TestPapelReclaimCrashHelper$")
  cmd.Env=append(os.Environ(),"PAPEL_GC_CRASH_PHASE="+phase,"PAPEL_GC_CRASH_DIR="+dir)
  out,err:=cmd.CombinedOutput();var exit *exec.ExitError
  if !errors.As(err,&exit){t.Fatalf("phase %s did not crash: %v %s",phase,err,out)}
  status,ok:=exit.Sys().(syscall.WaitStatus)
  if !ok||!status.Signaled()||status.Signal()!=syscall.SIGKILL{t.Fatalf("phase %s was not SIGKILL: %v %s",phase,err,out)}
 }
 run("after-commit")
 if _,err:=os.Stat(filepath.Join(dir,"streams",old,SegmentFileName));err!=nil{t.Fatalf("physical bytes should remain: %v",err)}
 if err:=RecoverStoreWithEvents(dir,nil);err!=nil{t.Fatal(err)}
 fs,err=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)}
 r:=&proofReclaimer{fs:fs};proofPending(t,r,1);proofRead(t,fs,"/live",[]byte("live"))
 proofAbsolute(t,fs,"/old",future,[]byte("new"),"")
 if err:=fs.Close();err!=nil{t.Fatal(err)}
 run("after-segment-remove")
 if _,err:=os.Stat(filepath.Join(dir,"streams",old,SegmentFileName));!errors.Is(err,os.ErrNotExist){t.Fatalf("partial deletion did not remove old segment: %v",err)}
 if st,err:=os.Stat(filepath.Join(dir,"streams",old));err!=nil||!st.IsDir(){t.Fatalf("expected old generation directory after partial deletion: %v %v",st,err)}
 if err:=RecoverStoreWithEvents(dir,nil);err!=nil{t.Fatal(err)}
 run("after-remove")
 if _,err:=os.Stat(filepath.Join(dir,"streams",old));!errors.Is(err,os.ErrNotExist){t.Fatalf("old path not removed: %v",err)}
 if err:=RecoverStoreWithEvents(dir,nil);err!=nil{t.Fatal(err)}
 fs,err=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)};defer fs.Close()
 r=&proofReclaimer{fs:fs};proofPending(t,r,1)
 tick,err:=r.tick(time.Now(),16,4);if err!=nil||tick.Drained!=1{t.Fatalf("idempotent drain %v %v",tick,err)}
 proofPending(t,r,0);proofRead(t,fs,"/live",[]byte("live"));proofRead(t,fs,"/old",[]byte("new"))
 t.Log("real child process SIGKILLed after durable intent, after segment removal before directory removal, and after directory fsync before acknowledgement; recovery preserved fresh generation and live bytes")
}
func TestPapelReclaimBboltReuse(t *testing.T){
 dir:=t.TempDir();fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)};defer fs.Close()
 now:=time.Now().UTC().Truncate(time.Second);expire:=now.Add(2*time.Second);future:=now.Add(time.Hour)
 for i:=0;i<80;i++{proofAbsolute(t,fs,fmt.Sprintf("/expiry/%03d",i),expire,[]byte("x"),"")}
 time.Sleep(time.Until(expire)+100*time.Millisecond)
 r:=&proofReclaimer{fs:fs}
 _,_,c,d:=proofConverge(t,r,time.Now(),80);if c!=80||d!=80{t.Fatalf("metadata convergence %d,%d",c,d)}
 // A write transaction makes old pages eligible for reuse, not truncation.
 if err:=fs.metaStore.db.Update(func(tx *bbolt.Tx)error{return nil});err!=nil{t.Fatal(err)}
 before:=fs.metaStore.db.Stats()
 path:=filepath.Join(dir,"metadata","metadata.db")
 s1,err:=os.Stat(path);if err!=nil{t.Fatal(err)}
 for i:=0;i<80;i++{proofAbsolute(t,fs,fmt.Sprintf("/newer/%03d",i),future,[]byte("x"),"")}
 after:=fs.metaStore.db.Stats()
 s2,err:=os.Stat(path);if err!=nil{t.Fatal(err)}
 if before.FreePageN+before.PendingPageN==0{t.Fatal("no reusable metadata pages")}
 if s2.Size()>s1.Size(){t.Fatalf("metadata file grew under same-cardinality refill %d -> %d",s1.Size(),s2.Size())}
 t.Logf("bbolt pages free/pending before=%d/%d after=%d/%d; file high-water %d -> %d bytes, no shrink claim",before.FreePageN,before.PendingPageN,after.FreePageN,after.PendingPageN,s1.Size(),s2.Size())
}

func TestPapelReclaimRejectsUnknownAndSymlink(t *testing.T){
 dir:=t.TempDir();fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)};defer fs.Close()
 now:=time.Now().UTC().Truncate(time.Second);expire:=now.Add(time.Second)
 proofAbsolute(t,fs,"/old",expire,[]byte("old"),"")
 generation:=fs.dirCache["/old"]
 root:=filepath.Join(dir,"streams")
 orphan:=filepath.Join(root,"unowned-fixture")
 if err:=os.Mkdir(orphan,0700);err!=nil{t.Fatal(err)}
 if err:=os.WriteFile(filepath.Join(orphan,SegmentFileName),[]byte("unowned"),0600);err!=nil{t.Fatal(err)}
 original:=filepath.Join(root,generation)
 held:=original+".held"
 if err:=os.Rename(original,held);err!=nil{t.Fatal(err)}
 if err:=os.Symlink(orphan,original);err!=nil{t.Fatal(err)}
 time.Sleep(time.Until(expire)+100*time.Millisecond)
 r:=&proofReclaimer{fs:fs}
 if ok,err:=r.commit("/old",time.Now());ok||err==nil{t.Fatalf("unsafe generation accepted: %v %v",ok,err)}
 proofPending(t,r,0)
 if !fs.metaStore.Has("/old"){t.Fatal("metadata removed on unsafe path")}
 // Only restore fixture paths, no unowned directory deletion.
 if err:=os.Remove(original);err!=nil{t.Fatal(err)}
 if err:=os.Rename(held,original);err!=nil{t.Fatal(err)}
 _,_,c,d:=proofConverge(t,r,time.Now(),5);if c!=1||d!=1{t.Fatalf("expected one known generation, %d/%d",c,d)}
 got,err:=os.ReadFile(filepath.Join(orphan,SegmentFileName));if err!=nil||string(got)!="unowned"{t.Fatal("unknown orphan modified")}
 t.Log("refused symlink without touching metadata, reclaimed known generation after restoring, unknown directory untouched")
}

func TestPapelReclaimScanPageBound(t *testing.T){
 dir:=t.TempDir();fs,err:=NewFileStore(FileStoreConfig{DataDir:dir});if err!=nil{t.Fatal(err)};defer fs.Close()
 now:=time.Now().UTC().Truncate(time.Second);expire:=now.Add(time.Second);future:=now.Add(time.Hour)
 // Non-expired prefix forces the full page, unlike an expiry-heavy fixture.
 for i:=0;i<37;i++{proofAbsolute(t,fs,fmt.Sprintf("/a-live/%03d",i),future,[]byte("live"),"")}
 proofAbsolute(t,fs,"/z-expired",expire,[]byte("expired"),"")
 time.Sleep(time.Until(expire)+100*time.Millisecond)
 r:=&proofReclaimer{fs:fs}
 a,err:=r.tick(time.Now(),16,4);if err!=nil||a.Scanned!=16||a.Committed!=0{t.Fatalf("first page %v %v",a,err)}
 b,err:=r.tick(time.Now(),16,4);if err!=nil||b.Scanned!=16||b.Committed!=0{t.Fatalf("second page %v %v",b,err)}
 c,err:=r.tick(time.Now(),16,4);if err!=nil||c.Scanned!=6||c.Committed!=1{t.Fatalf("third page %v %v",c,err)}
 d,err:=r.tick(time.Now(),16,4);if err!=nil||d.Drained!=1||d.Scanned!=16||d.Committed!=0{t.Fatalf("wrap page %v %v",d,err)}
 for i:=0;i<37;i++{proofRead(t,fs,fmt.Sprintf("/a-live/%03d",i),[]byte("live"))}
 proofPending(t,r,0)
 t.Logf("actual sparse-expiry pages %d/%d/%d, wrap=%d, no live modifications",a.Scanned,b.Scanned,c.Scanned,d.Scanned)
}
