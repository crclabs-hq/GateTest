package client

import (
	"crypto/tls"
	"net/http"
)

// Options carries an operator-chosen switch, off unless the config names it.
type Options struct {
	AllowInsecureTLS bool
}

// New verifies certificates unless the operator explicitly opted out.
func New(opts Options) *http.Client {
	tr := &http.Transport{
		TLSClientConfig: &tls.Config{InsecureSkipVerify: opts.AllowInsecureTLS, MinVersion: tls.VersionTLS12},
	}
	return &http.Client{Transport: tr}
}
