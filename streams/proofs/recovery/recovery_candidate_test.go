package store

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestPapelRecoveryForkAndPartialTail(t *testing.T) {
	dir := t.TempDir()
	fs, err := NewFileStore(FileStoreConfig{DataDir: dir})
	if err != nil { t.Fatal(err) }
	parent, _, err := fs.Create("/parent", CreateOptions{ContentType: "text/plain", InitialData: []byte("parent")})
	if err != nil { t.Fatal(err) }
	fork, _, err := fs.Create("/fork", CreateOptions{ContentType: "text/plain", ForkedFrom: "/parent"})
	if err != nil { t.Fatal(err) }
	if !fork.ForkOffset.Equal(parent.CurrentOffset) || parent.CurrentOffset.IsZero() { t.Fatal("invalid fixture fork offset") }
	if _, _, err := fs.Create("/unaffected", CreateOptions{ContentType: "text/plain", InitialData: []byte("live")}); err != nil { t.Fatal(err) }
	epoch, seq0, seq1 := int64(1), int64(0), int64(1)
	opts := AppendOptions{ProducerId:"fixture-producer", ProducerEpoch:&epoch, ProducerSeq:&seq0, Seq:"fixture-seq"}
	initial, err := fs.Append("/fork", []byte("child"), opts)
	if err != nil || initial.ProducerResult != ProducerResultAccepted { t.Fatalf("initial append: %v %v", initial,err) }
	forkBefore, err := fs.Get("/fork")
	if err != nil { t.Fatal(err) }
	physicalPath := filepath.Join(dir,"streams",fs.dirCache["/fork"],SegmentFileName)
	clean, err := os.Stat(physicalPath)
	if err != nil { t.Fatal(err) }
	if clean.Size() != int64(LengthPrefixSize+len("child")) ||
	   forkBefore.CurrentOffset.ByteOffset != forkBefore.ForkOffset.ByteOffset+uint64(clean.Size()) {
		t.Fatalf("unexpected logical/physical offsets: %v %v %d", forkBefore.CurrentOffset, forkBefore.ForkOffset, clean.Size())
	}
	if err := fs.Close(); err != nil { t.Fatal(err) }
	// A genuine partial frame in the disposable fixture, plus a deliberately
	// mismatched checkpoint. Recovery must exercise the actual metadata write
	// path without deadlock; producer state of the valid frame is unchanged.
	f, err := os.OpenFile(physicalPath,os.O_APPEND|os.O_WRONLY,0600)
	if err != nil { t.Fatal(err) }
	if _, err := f.Write([]byte{0,0}); err != nil { t.Fatal(err) }
	if err := f.Close(); err != nil { t.Fatal(err) }
	metaStore, err := NewBboltMetadataStore(filepath.Join(dir,"metadata"))
	if err != nil { t.Fatal(err) }
	if err := metaStore.UpdateOffset("/fork", forkBefore.CurrentOffset.Add(999), ""); err != nil { t.Fatal(err) }
	if err := metaStore.Close(); err != nil { t.Fatal(err) }
	var recoveryEvents []RecoveryEvent
	if err := RecoverStoreWithEvents(dir,func(e RecoveryEvent){ recoveryEvents=append(recoveryEvents,e) }); err != nil { t.Fatal(err) }
	if len(recoveryEvents)!=1 || recoveryEvents[0].StreamPath!="/fork" || recoveryEvents[0].DiscardedBytes!=2 {
		t.Fatalf("wrong recovery event: %#v",recoveryEvents)
	}
	after,err:=os.Stat(physicalPath)
	if err!=nil || after.Size()!=clean.Size() { t.Fatalf("wrong physical recovery: %v %v",after,err) }
	reopened,err:=NewFileStore(FileStoreConfig{DataDir:dir})
	if err!=nil {t.Fatal(err)}
	defer reopened.Close()
	got,err:=reopened.Get("/fork")
	if err!=nil || !got.CurrentOffset.Equal(forkBefore.CurrentOffset) ||
	   !got.ForkOffset.Equal(forkBefore.ForkOffset) || got.LastSeq!=forkBefore.LastSeq { t.Fatalf("wrong recovered fork: %v %v",got,err) }
	p,err:=reopened.Get("/parent")
	if err!=nil || p.RefCount!=1 {t.Fatalf("parent refcount: %v %v",p,err)}
	messages,_,err:=reopened.Read("/fork",ZeroOffset)
	if err!=nil || len(messages)!=2 || !bytes.Equal(messages[0].Data,[]byte("parent")) || !bytes.Equal(messages[1].Data,[]byte("child")) {
		t.Fatalf("lost inherited or child message: %#v %v",messages,err)
	}
	unaffected,_,err:=reopened.Read("/unaffected",ZeroOffset)
	if err!=nil || len(unaffected)!=1 || !bytes.Equal(unaffected[0].Data,[]byte("live")) {t.Fatalf("unaffected bytes: %#v %v",unaffected,err)}
	// The pre-crash producer receipt still deduplicates the same accepted append.
	dup,err:=reopened.Append("/fork",[]byte("child"),opts)
	if err!=nil || dup.ProducerResult!=ProducerResultDuplicate || !dup.Offset.Equal(forkBefore.CurrentOffset) {t.Fatalf("duplicate: %v %v",dup,err)}
	next,err:=reopened.Append("/fork",[]byte("next"),AppendOptions{ProducerId:"fixture-producer",ProducerEpoch:&epoch,ProducerSeq:&seq1,Seq:"fixture-seq-2"})
	if err!=nil || next.ProducerResult!=ProducerResultAccepted || !next.Offset.Equal(forkBefore.CurrentOffset.Add(uint64(LengthPrefixSize+len("next")))) {
		t.Fatalf("next append: %v %v",next,err)
	}
	messages,_,err=reopened.Read("/fork",ZeroOffset)
	if err!=nil || len(messages)!=3 || !bytes.Equal(messages[2].Data,[]byte("next")) {t.Fatalf("post-restart append: %#v %v",messages,err)}
	t.Logf("physical recovered bytes=%d; inherited base=%s logical recovered=%s next=%s producer duplicate suppressed, parent refcount=%d",after.Size(),got.ForkOffset.String(),got.CurrentOffset.String(),next.Offset.String(),p.RefCount)
}

func TestPapelRecoveryMissingSegmentPreservesReferencedMetadata(t *testing.T) {
	dir:=t.TempDir()
	fs,err:=NewFileStore(FileStoreConfig{DataDir:dir})
	if err!=nil {t.Fatal(err)}
	_,_,err=fs.Create("/parent",CreateOptions{ContentType:"text/plain",InitialData:[]byte("parent")})
	if err!=nil {t.Fatal(err)}
	_,_,err=fs.Create("/fork",CreateOptions{ContentType:"text/plain",ForkedFrom:"/parent"})
	if err!=nil {t.Fatal(err)}
	_,_,err=fs.Create("/unaffected",CreateOptions{ContentType:"text/plain",InitialData:[]byte("live")})
	if err!=nil {t.Fatal(err)}
	segPath:=filepath.Join(dir,"streams",fs.dirCache["/parent"],SegmentFileName)
	if err:=fs.Close();err!=nil{t.Fatal(err)}
	// Remove the fixture from its expected path without destroying its bytes.
	if err:=os.Rename(segPath,segPath+".fixture-held");err!=nil{t.Fatal(err)}
	err=RecoverStoreWithEvents(dir,nil)
	if err==nil || !strings.Contains(err.Error(),"preserving metadata for unrecoverable segment /parent") {t.Fatalf("expected fail-closed error: %v",err)}
	meta,err:=NewBboltMetadataStore(filepath.Join(dir,"metadata"))
	if err!=nil{t.Fatal(err)}
	paths,err:=meta.List()
	if err!=nil || len(paths)!=3 {t.Fatalf("metadata erased: %v %v",paths,err)}
	p,_,err:=meta.Get("/parent")
	if err!=nil || p.RefCount!=1 {t.Fatalf("parent reference lost: %v %v",p,err)}
	if err:=meta.Close();err!=nil{t.Fatal(err)}
	if err:=os.Rename(segPath+".fixture-held",segPath);err!=nil{t.Fatal(err)}
	if err:=RecoverStoreWithEvents(dir,nil);err!=nil{t.Fatal(err)}
	reopened,err:=NewFileStore(FileStoreConfig{DataDir:dir})
	if err!=nil{t.Fatal(err)}
	defer reopened.Close()
	m,_,err:=reopened.Read("/fork",ZeroOffset)
	if err!=nil || len(m)!=1 || !bytes.Equal(m[0].Data,[]byte("parent")){t.Fatalf("restored parent unreadable: %v %v",m,err)}
	t.Log("missing parent segment failed closed; all metadata and referenced bytes preserved; restored fixture reads")
}

func TestPapelRecoveryMetadataPagesBounded(t *testing.T) {
	dir:=t.TempDir()
	meta,err:=NewBboltMetadataStore(dir)
	if err!=nil{t.Fatal(err)}
	defer meta.Close()
	for i:=0;i<513;i++{
		// Fixed width lexical fixture keys.
		path:="/page/"+time.Unix(int64(i),0).UTC().Format("20060102T150405")
		if err:=meta.Put(&StreamMetadata{Path:path,ContentType:"text/plain",CreatedAt:time.Now()}, "fixture");err!=nil{t.Fatal(err)}
	}
	cursor:=""
	seen:=map[string]bool{}
	var sizes []int
	for{
		page,err:=meta.ListPage(cursor,256)
		if err!=nil {t.Fatal(err)}
		sizes=append(sizes,len(page))
		for _,path:=range page{
			if path<=cursor || seen[path]{t.Fatalf("duplicate/reversed path: %s",path)}
			seen[path]=true;cursor=path
		}
		if len(page)<256{break}
	}
	if len(seen)!=513 || len(sizes)!=3 || sizes[0]!=256 || sizes[1]!=256 || sizes[2]!=1 {t.Fatalf("page bound: %v unique=%d",sizes,len(seen))}
	t.Logf("actual bbolt key pages %v; 513 unique copied keys",sizes)
}
