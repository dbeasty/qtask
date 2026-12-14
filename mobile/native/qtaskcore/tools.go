//go:build tools

package qtaskcore

// gomobile bind generates code that imports this package, so it has to be in
// the module graph, but nothing here imports it. Without this line
// `go mod tidy` removes it and the next scripts/build-mobile-core.sh fails.
import _ "golang.org/x/mobile/bind"
