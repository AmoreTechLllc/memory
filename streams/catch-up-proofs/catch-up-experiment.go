// This file is copied only into the disposable catch-up experiment build.
package store

import (
	"encoding/binary"
	"fmt"
	"path/filepath"
)

const (
	catchUpFrameBytes = 256 * 1024
	catchUpMessages   = 128
)

// readCatchUpSegment runs under the same generation lock as Read. tail is
// the committed position sampled under that lock. The returned offsets are
// physical frame boundaries, exactly as with ReadMessages.
func (s *FileStore) readCatchUpSegment(dirName string, start, tail Offset) ([]Message, error) {
	if !start.LessThan(tail) {
		return nil, nil
	}
	reader, err := NewSegmentReader(filepath.Join(s.dataDir, "streams", dirName, SegmentFileName))
	if err != nil {
		return nil, fmt.Errorf("open catch-up segment: %w", err)
	}
	defer reader.Close()
	if err := reader.SeekToOffset(start.ByteOffset); err != nil {
		return nil, err
	}

	var messages []Message
	current := start
	for current.LessThan(tail) && len(messages) < catchUpMessages {
		// Look at the next length before allocating or reading its payload.
		prefix, err := reader.reader.Peek(LengthPrefixSize)
		if err != nil {
			return nil, err
		}
		size := uint64(binary.BigEndian.Uint32(prefix))
		frameBytes := size + LengthPrefixSize
		if size > MaxMessageSize || frameBytes > tail.ByteOffset-current.ByteOffset {
			return nil, ErrCorruptedSegment
		}
		if len(messages) > 0 && current.ByteOffset-start.ByteOffset+frameBytes > catchUpFrameBytes {
			break
		}
		data, err := ReadMessage(reader.reader)
		if err != nil {
			return nil, err
		}
		current = current.Add(frameBytes)
		messages = append(messages, Message{Data: data, Offset: current})
	}
	return messages, nil
}
