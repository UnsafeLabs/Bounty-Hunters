package tls

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"math/rand"
	"sync"
)

// TLS represents a TLS configuration with known cipher suites.
type TLS struct {
	mu         sync.Mutex
	knownSuites []*CipherSuite
	suiteCache  map[uint16]*CipherSuite
}

// NewTLS creates a new TLS configuration.
func NewTLS() *TLS {
	return &TLS{
		knownSuites: []*CipherSuite{
			{ID: 0x0017, Name: "TLS_AES_128_GCM_SHA256"},
			{ID: 0x0013, Name: "TLS_AES_256_GCM_SHA384"},
			{ID: 0x01301, Name: "TLS_CHACHA20_POLY1305_SHA256"},
		},
		suiteCache: make(map[uint16]*CipherSuite),
	}
}

// knownSuites returns the list of known cipher suites.
func (r *TLS) knownSuites() []*CipherSuite {
	return r.knownSuites
}

// lookupSuite returns the cipher suite for the given ID, using a cache.
func (r *TLS) lookupSuite(id uint16) *CipherSuite {
	r.mu.Lock()
	defer r.mu.Unlock()
	if suite, ok := r.suiteCache[id]; ok {
		return suite
	}
	// Search knownSuites for the suite with the given ID.
	for _, s := range r.knownSuites() {
		if s.ID == id {
			r.suiteCache[id] = s
			return s
		}
	}
	return nil
}

// addKnownSuite adds a cipher suite to the known suites list.
func (r *TLS) addKnownSuite(s *CipherSuite) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.knownSuites = append(r.knownSuites, s)
}

// knownSuites returns the list of known cipher suites (thread-safe).
func (r *TLS) KnownSuites() []*CipherSuite {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.knownSuites
}
