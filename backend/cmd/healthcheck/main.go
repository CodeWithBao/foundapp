// healthcheck probes only the local backend; it never accepts a remote target.
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unifind-dntu/internal/health"
)

func main() {
	jsonMode := flag.Bool("json", false, "emit safe readiness metadata")
	flag.Parse()
	port := os.Getenv("PORT")
	if port == "" {
		port = "8080"
	}
	portNumber, e := strconv.Atoi(port)
	if e != nil || portNumber < 1 || portNumber > 65535 {
		fail(*jsonMode)
	}
	req, err := http.NewRequest("GET", "http://127.0.0.1:"+port+"/api/ready", nil)
	if err != nil {
		fail(*jsonMode)
	}
	secret := os.Getenv("ORIGIN_PROXY_SECRET")
	if secret == "" {
		path := os.Getenv("ORIGIN_PROXY_SECRET_FILE")
		if path == "" {
			path = "/run/secrets/proxy_secret"
		}
		if data, err := os.ReadFile(path); err == nil {
			secret = strings.TrimSpace(string(data))
		}
	}
	req.Header.Set("X-Origin-Secret", secret)
	client := &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		fail(*jsonMode)
	}
	defer resp.Body.Close()
	var result health.Result
	if json.NewDecoder(http.MaxBytesReader(nil, resp.Body, 16384)).Decode(&result) != nil {
		fail(*jsonMode)
	}
	if *jsonMode {
		json.NewEncoder(os.Stdout).Encode(result)
	} else {
		fmt.Println(result.Status)
	}
	if resp.StatusCode != 200 || result.Status != "ok" {
		os.Exit(1)
	}
}
func fail(jsonMode bool) {
	if jsonMode {
		fmt.Println(`{"status":"unavailable","db":"unavailable","schema":"unavailable"}`)
	} else {
		fmt.Println("unavailable")
	}
	os.Exit(1)
}
