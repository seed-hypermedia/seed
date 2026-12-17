package daemon

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"seed/backend/util/sqlite/sqlitex"
)

const (
	// perfDebugMaxApp is how many bytes of the desktop app's files a capture
	// takes. The traces in them are compressed already.
	perfDebugMaxApp = 100 << 20
	// perfDebugAppDirAge is when a directory left behind by a daemon that was
	// killed is deleted. No capture is followed for that long.
	perfDebugAppDirAge = 2 * time.Hour
	// perfDebugUnfinished ends the name of a file the app is still writing.
	perfDebugUnfinished = ".tmp"
)

// captureName is the name of a capture without its extension.
func captureName(ep sqlitex.PerfDebugEvent) string {
	return "perf_debug-" + ep.When.Format("20060102-150405")
}

// appDir is where the desktop app puts its files for the capture of ep.
func (r *perfDebugRecorder) appDir(ep sqlitex.PerfDebugEvent) string {
	return filepath.Join(r.dir, captureName(ep)+".app")
}

func (r *perfDebugRecorder) makeAppDir(ep sqlitex.PerfDebugEvent) (string, error) {
	dir := r.appDir(ep)

	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}

	return dir, nil
}

// save writes the capture, with the files the desktop app has finished.
func (r *perfDebugRecorder) save(c *perfCapture) error {
	return writeZip(c.path, c.files, func(zw *zip.Writer) error {
		return addAppFiles(zw, c.appDir, r.maxApp)
	})
}

// addAppFiles copies the files of dir into the zip, under app/, until they add
// up to limit bytes. The small ones go first, so that a large trace cannot
// push out the files that explain it. What is left out, or cannot be read, is
// listed in the zip: the app's files must never cost the rest of the capture.
func addAppFiles(zw *zip.Writer, dir string, limit int64) error {
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) == 0 {
		// No desktop app, or it recorded nothing.
		return nil //nolint:nilerr // The capture is complete without them.
	}

	var (
		infos   []os.FileInfo
		leftOut []string
	)

	for _, e := range entries {
		if !e.Type().IsRegular() || strings.HasSuffix(e.Name(), perfDebugUnfinished) {
			continue
		}

		info, err := e.Info()
		if err != nil {
			leftOut = append(leftOut, fmt.Sprintf("%s: %v", e.Name(), err))
			continue
		}

		infos = append(infos, info)
	}

	sort.SliceStable(infos, func(i, j int) bool { return infos[i].Size() < infos[j].Size() })

	for _, info := range infos {
		if info.Size() > limit {
			leftOut = append(leftOut, fmt.Sprintf("%s: too large, %d bytes", info.Name(), info.Size()))
			continue
		}

		limit -= info.Size()

		f, err := os.Open(filepath.Join(dir, info.Name()))
		if err != nil {
			leftOut = append(leftOut, fmt.Sprintf("%s: %v", info.Name(), err))
			continue
		}

		err = addAppFile(zw, f, info)
		_ = f.Close()

		if err != nil {
			return err
		}
	}

	if len(leftOut) == 0 {
		return nil
	}

	w, err := zw.Create("app/left-out.txt")
	if err != nil {
		return err
	}

	_, err = io.WriteString(w, strings.Join(leftOut, "\n")+"\n")

	return err
}

func addAppFile(zw *zip.Writer, f io.Reader, info os.FileInfo) error {
	h := &zip.FileHeader{Name: "app/" + info.Name(), Method: zip.Deflate, Modified: info.ModTime()}

	// Compressing it again would only use the CPU, at every save.
	if strings.HasSuffix(info.Name(), ".gz") {
		h.Method = zip.Store
	}

	w, err := zw.CreateHeader(h)
	if err != nil {
		return err
	}

	_, err = io.Copy(w, io.LimitReader(f, info.Size()))

	return err
}

// pruneAppDirs deletes the directories of captures that ended without
// cleaning up.
func (r *perfDebugRecorder) pruneAppDirs() error {
	dirs, err := filepath.Glob(filepath.Join(r.dir, "perf_debug-*.app"))
	if err != nil {
		return err
	}

	for _, dir := range dirs {
		info, err := os.Stat(dir)
		if err != nil || time.Since(info.ModTime()) < perfDebugAppDirAge {
			continue
		}

		if err := os.RemoveAll(dir); err != nil {
			return err
		}
	}

	return nil
}
