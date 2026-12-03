package bridge

import (
	"context"
	"errors"
	"io"
	"testing"
	"time"
)

func TestStoppedReaderHonorsCallDeadline(t *testing.T) {
	reader, writer := io.Pipe()
	t.Cleanup(func() { reader.Close(); writer.Close() })
	p := &Peer{input: writer, outgoing: make(chan outbound), pending: make(map[string]chan message), done: make(chan struct{})}
	go p.writeFrames()
	defer p.finish()
	for range 2 {
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		result := make(chan error, 1)
		go func() { result <- p.Call(ctx, "legacy.tick", nil, nil) }()
		select {
		case err := <-result:
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal(err)
			}
		case <-time.After(350 * time.Millisecond):
			cancel()
			t.Fatal("call stayed blocked after its write deadline")
		}
		cancel()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.pending) != 0 {
		t.Fatal("timed-out calls retained")
	}
}
