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

type catchUpPage struct {
	current  Offset
	bytes    uint64
	messages []Message
}

// The caller holds the incumbent generation lock for the whole traversal.
func (s *FileStore) readCatchUpChain(meta *StreamMetadata, dirName string, start Offset) ([]Message, error) {
	page := catchUpPage{current: start}
	_, err := s.fillCatchUpPage(meta, dirName, meta.CurrentOffset, &page)
	return page.messages, err
}

// limit is capped by each descendant's fork point. Return false when the
// next whole frame belongs on a new page.
func (s *FileStore) fillCatchUpPage(meta *StreamMetadata, dirName string, limit Offset, page *catchUpPage) (bool, error) {
	if !page.current.LessThan(limit) {
		return true, nil
	}
	base := uint64(0)
	if meta.ForkedFrom != "" {
		inheritedEnd := meta.ForkOffset
		if limit.LessThan(inheritedEnd) {
			inheritedEnd = limit
		}
		if page.current.LessThan(inheritedEnd) {
			source, ok := s.metaCache[meta.ForkedFrom]
			if !ok || source.CurrentOffset.LessThan(inheritedEnd) {
				return false, ErrCorruptedSegment
			}
			done, err := s.fillCatchUpPage(source, s.dirCache[meta.ForkedFrom], inheritedEnd, page)
			if err != nil || !done {
				return done, err
			}
		}
		if !page.current.LessThan(limit) {
			return true, nil
		}
		base = meta.ForkOffset.ByteOffset
	}

	reader, err := NewSegmentReader(filepath.Join(s.dataDir, "streams", dirName, SegmentFileName))
	if err != nil {
		return false, fmt.Errorf("open catch-up segment: %w", err)
	}
	defer reader.Close()
	if err := reader.SeekToOffset(page.current.ByteOffset - base); err != nil {
		return false, err
	}
	for page.current.LessThan(limit) {
		if len(page.messages) == catchUpMessages {
			return false, nil
		}
		prefix, err := reader.reader.Peek(LengthPrefixSize)
		if err != nil {
			return false, err
		}
		size := uint64(binary.BigEndian.Uint32(prefix))
		frameBytes := size + LengthPrefixSize
		if size > MaxMessageSize || frameBytes > limit.ByteOffset-page.current.ByteOffset {
			return false, ErrCorruptedSegment
		}
		if len(page.messages) > 0 && page.bytes+frameBytes > catchUpFrameBytes {
			return false, nil
		}
		data, err := ReadMessage(reader.reader)
		if err != nil {
			return false, err
		}
		page.current = page.current.Add(frameBytes)
		page.bytes += frameBytes
		page.messages = append(page.messages, Message{Data: data, Offset: page.current})
	}
	return true, nil
}
