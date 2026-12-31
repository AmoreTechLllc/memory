package durablestreams

import (
 "testing"
 "time"
)

func TestPapelAbsoluteExpiryConfig(t *testing.T){
 for _,c:=range []struct{enabled,interval string;want time.Duration;invalid bool}{
  {"","",0,false},{"false","",0,false},{"true","",time.Minute,false},
  {"true","5",5*time.Second,false},{"true","3600",time.Hour,false},
  {"true","4",0,true},{"true","3601",0,true},{"true","garbage",0,true},
  {"false","5",0,true},{"","5",0,true},{"1","",0,true},{"TRUE","",0,true},
 }{
  t.Setenv("PAPEL_STREAM_ABSOLUTE_EXPIRY_GC",c.enabled)
  t.Setenv("PAPEL_STREAM_ABSOLUTE_EXPIRY_GC_INTERVAL_SECONDS",c.interval)
  got,err:=absoluteExpiryGCIntervalFromEnv()
  if (err!=nil)!=c.invalid||got!=c.want{t.Fatalf("configuration %q %q: %v %v",c.enabled,c.interval,got,err)}
 }
 t.Log("unset is OFF, explicit true required, interval alone cannot activate, invalid configuration fails closed")
}
