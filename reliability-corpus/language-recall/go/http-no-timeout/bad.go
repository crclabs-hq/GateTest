package main

import (
	"log"
	"net/http"
)

func main() {
	http.HandleFunc("/", handler)
	// gatetest-expect: http-no-timeout
	log.Fatal(http.ListenAndServe(":8080", nil))
}

func handler(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(http.StatusNoContent)
}
