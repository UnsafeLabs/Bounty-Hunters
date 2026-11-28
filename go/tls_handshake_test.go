package tls

import (
	"sync"
	"testing"
)

func TestKnownSuites(t *testing.T) {
	t.Parallel()
	tls := NewTLS()
	got := tls.KnownSuites()
	if len(got) == 0 {
		t.Error("expected at least one known suite")
	}
}

func TestConcurrentLookup(t *testing.T) {
	t.Parallel()
	tls := NewTLS()
	var wg sync.WaitGroup
	for i := 0; i < 100; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			// Lookup ID 0x1301 which should return TLS_AES_128_GCM_SHA256
			s := tls.lookupSuite(0x1301)
			if s == nil || s.Name != "TLS_AES_128_GCM_SHA256" {
				t.Errorf("expected TLS_AES_128_GCM_SHA256, got %v", s)
			}
		}()
	}
	wg.Wait()
}
