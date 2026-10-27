package client

import (
	"crypto/tls"
	"net/http"
)

// New returns a client that accepts any certificate, including an attacker's.
func New() *http.Client {
	tr := &http.Transport{
		// gatetest-expect: tls-insecure-skip-verify
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}
	return &http.Client{Transport: tr}
}
