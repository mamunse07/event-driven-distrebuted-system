package main

// Dev/test only: an in-process 3-broker Kafka-protocol cluster (franz-go's kfake).
// NOT Apache Kafka — see README.md.

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync"
	"syscall"

	"github.com/twmb/franz-go/pkg/kfake"
)

func main() {
	port := 9092
	if p := os.Getenv("PORT"); p != "" {
		port, _ = strconv.Atoi(p)
	}
	conns := newConnTracker()
	opts := []kfake.Opt{
		kfake.ListenFn(conns.listen), // Part 38.2: so a removed broker's open connections can be closed
		kfake.Ports(port, port+1, port+2),
		kfake.NumBrokers(3),
		kfake.AllowAutoTopicCreation(), // the clients' own internal topics; ShopFlow topics are created explicitly
	}
	// Part 34: TLS listeners (like MSK's port 9094) when TLS_CERT and TLS_KEY name a PEM certificate and key
	if certFile, keyFile := os.Getenv("TLS_CERT"), os.Getenv("TLS_KEY"); certFile != "" && keyFile != "" {
		cert, err := tls.LoadX509KeyPair(certFile, keyFile)
		if err != nil {
			panic(err)
		}
		opts = append(opts, kfake.TLS(&tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12}))
		fmt.Println("kafka-test-cluster: TLS on")
	}
	c, err := kfake.NewCluster(opts...)
	if err != nil {
		panic(err)
	}
	fmt.Println("kafka-test-cluster listening on", c.ListenAddrs())
	if addr := os.Getenv("CONTROL_ADDR"); addr != "" {
		go control(c, addr, port, conns)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt, syscall.SIGTERM)
	<-sig
	c.Close()
}

// Part 37: a control endpoint for failure drills (CONTROL_ADDR=127.0.0.1:9099). Loopback only; never in a
// deployment. kfake keeps ONE copy of every partition in memory: "losing" a broker moves leadership, it cannot
// lose data — the drill shows what CLIENTS do when a broker disappears, not what replication does.
//
//	POST /brokers/{id}/remove    the broker stops listening AND its open connections are closed (Part 38.2:
//	                             kfake only closes the listener — a client kept talking to the removed broker on
//	                             its old socket, and when the id came back it was a different object that was not
//	                             the leader. KEEP_CONNS_ON_REMOVE=true restores that behaviour, for the A/B)
//	POST /brokers/{id}/add       it comes back on its old port (9092 + id)
//	POST /leaders/shuffle        a leader election for every partition
//	GET  /leaders?topic=t        partition → leader
func control(c *kfake.Cluster, addr string, basePort int, conns *connTracker) {
	reply := func(w http.ResponseWriter, v any, err error) {
		w.Header().Set("content-type", "application/json")
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			v = map[string]string{"error": err.Error()}
		}
		_ = json.NewEncoder(w).Encode(v)
	}
	id := func(r *http.Request) (int32, error) {
		n, err := strconv.Atoi(r.PathValue("id"))
		return int32(n), err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /brokers/{id}/remove", func(w http.ResponseWriter, r *http.Request) {
		n, err := id(r)
		if err == nil {
			err = c.RemoveNode(n)
		}
		closed := 0
		if err == nil && os.Getenv("KEEP_CONNS_ON_REMOVE") != "true" {
			closed = conns.closePort(basePort + int(n))
		}
		reply(w, map[string]any{"removed": n, "connectionsClosed": closed}, err)
	})
	mux.HandleFunc("POST /brokers/{id}/add", func(w http.ResponseWriter, r *http.Request) {
		n, err := id(r)
		var node int32
		var p int
		if err == nil {
			node, p, err = c.AddNode(n, basePort+int(n))
		}
		reply(w, map[string]any{"added": node, "port": p}, err)
	})
	mux.HandleFunc("POST /leaders/shuffle", func(w http.ResponseWriter, r *http.Request) {
		c.ShufflePartitionLeaders()
		reply(w, map[string]bool{"shuffled": true}, nil)
	})
	mux.HandleFunc("GET /leaders", func(w http.ResponseWriter, r *http.Request) {
		out := map[int32]int32{}
		for _, p := range c.PartitionInfos(r.URL.Query().Get("topic")) {
			out[p.Partition] = p.Leader
		}
		reply(w, out, nil)
	})
	if err := http.ListenAndServe(addr, mux); err != nil {
		fmt.Println("control endpoint:", err)
	}
}

// connTracker remembers every accepted connection per listening port. A real broker that dies takes its TCP
// connections with it (the client sees a reset); kfake's RemoveNode closes only the listener.
type connTracker struct {
	mu    sync.Mutex
	conns map[int]map[net.Conn]struct{}
}

func newConnTracker() *connTracker { return &connTracker{conns: map[int]map[net.Conn]struct{}{}} }

func (t *connTracker) listen(network, address string) (net.Listener, error) {
	ln, err := net.Listen(network, address)
	if err != nil {
		return nil, err
	}
	return &trackedListener{Listener: ln, t: t, port: ln.Addr().(*net.TCPAddr).Port}, nil
}

func (t *connTracker) closePort(port int) int {
	t.mu.Lock()
	defer t.mu.Unlock()
	n := 0
	for c := range t.conns[port] {
		_ = c.Close()
		n++
	}
	delete(t.conns, port)
	return n
}

type trackedListener struct {
	net.Listener
	t    *connTracker
	port int
}

func (l *trackedListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	l.t.mu.Lock()
	if l.t.conns[l.port] == nil {
		l.t.conns[l.port] = map[net.Conn]struct{}{}
	}
	l.t.conns[l.port][c] = struct{}{}
	l.t.mu.Unlock()
	return c, nil
}
