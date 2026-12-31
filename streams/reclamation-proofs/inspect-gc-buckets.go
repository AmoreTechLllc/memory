// Standalone read-only disposable metadata inspector. Never opens a live database.
package main

import (
 "encoding/json"
 "fmt"
 "os"
 "path/filepath"
 "time"
 "go.etcd.io/bbolt"
)

func main(){
 if os.Getenv("CI")!="true"||len(os.Args)!=3{panic("isolated CI only")}
 path:=filepath.Clean(os.Args[2])
 if filepath.Base(path)!="metadata.db"||filepath.Base(filepath.Dir(path))!="metadata"||
  filepath.Base(filepath.Dir(filepath.Dir(path)))!="durable-streams-expiry-proof-data"{panic("unexpected fixture database")}
 db,err:=bbolt.Open(path,0600,&bbolt.Options{ReadOnly:true,Timeout:time.Second})
 if err!=nil{panic(err)};defer db.Close()
 result:=map[string]any{}
 err=db.View(func(tx *bbolt.Tx)error{
  j:=tx.Bucket([]byte("papel-expiry-intents-v1"));s:=tx.Bucket([]byte("papel-expiry-stats-v1"))
  result["journalBucketPresent"]=j!=nil;result["statsBucketPresent"]=s!=nil
  cursorPresent:=s!=nil&&s.Get([]byte("sweep-cursor-v1"))!=nil
  result["cursorStatePresent"]=cursorPresent
  switch os.Args[1]{
  case "off":
   if j!=nil||s!=nil{return fmt.Errorf("default OFF wrote GC state")}
  case "on":
   if j==nil||s==nil||!cursorPresent{return fmt.Errorf("opt-in durable GC state missing")}
   if k,_:=j.Cursor().First();k!=nil{return fmt.Errorf("journal not drained")}
   var m map[string]uint64
   // Counters contain an optional string class; inspect only exact numerical fields.
   var raw map[string]json.RawMessage
   if err:=json.Unmarshal(s.Get([]byte("counters")),&raw);err!=nil{return err}
   m=map[string]uint64{}
   for _,key:=range []string{"committed","drained","reclaimed_bytes","pending","pending_bytes","retry_failures"}{
    var n uint64;if err:=json.Unmarshal(raw[key],&n);err!=nil{return err};m[key]=n
   }
   if m["committed"]!=18||m["drained"]!=18||m["pending"]!=0||m["pending_bytes"]!=0||m["reclaimed_bytes"]<2097686||m["retry_failures"]!=0{return fmt.Errorf("unexpected durable counters: %v",m)}
   result["counters"]=m
  default:return fmt.Errorf("invalid inspection mode")
  };return nil
 });if err!=nil{panic(err)}
 if err:=json.NewEncoder(os.Stdout).Encode(result);err!=nil{panic(err)}
}
