"""Apply the catch-up experiment to a throwaway, already patched Caddy module."""
from pathlib import Path
import argparse
import os

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("module", type=Path)
parser.add_argument("--large", action="store_true", help="use 512 messages / 1 MiB")
args = parser.parse_args()
root = args.module.resolve(strict=True)
if os.environ.get("PAPEL_STREAM_CATCH_UP_PROOF") != "confirmed" or root.name != "pinned-streams-catch-up-experiment":
    parser.error("requires an explicitly confirmed disposable module copy")

def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError("pinned source anchor mismatch")
    return source.replace(old, new, 1)

module = (root / "go.mod").read_text().splitlines()[0]
if module != "module github.com/durable-streams/durable-streams/packages/caddy-plugin":
    parser.error("unexpected module")

handler_path = root / "handler.go"
store_path = root / "store" / "file_store.go"
experiment_path = root / "store" / "papel_catch_up_experiment.go"
if experiment_path.exists():
    parser.error("experiment already applied")

handler = replace_once(
    handler_path.read_text(),
    "\t// Read messages\n\tmessages, _, err := h.store.Read(path, effectiveOffset)",
    """\t// Only ordinary catch-up reads use the experimental path.
\tread := h.store.Read
\tif fileStore, ok := h.store.(*store.FileStore); ok && liveMode == "" {
\t\tread = fileStore.ReadCatchUpExperiment
\t}
\tmessages, _, err := read(path, effectiveOffset)""",
)
file_store = replace_once(
    store_path.read_text(),
    "func (s *FileStore) Read(path string, offset Offset) ([]Message, bool, error) {",
    """func (s *FileStore) Read(path string, offset Offset) ([]Message, bool, error) {
\treturn s.read(path, offset, false)
}

func (s *FileStore) ReadCatchUpExperiment(path string, offset Offset) ([]Message, bool, error) {
\treturn s.read(path, offset, true)
}

func (s *FileStore) read(path string, offset Offset, bounded bool) ([]Message, bool, error) {""",
)
file_store = replace_once(
    file_store,
    "\t// Read messages across fork chain\n\tmessages, err := s.readForkedStream(meta, dirName, offset)",
    """\tvar messages []Message
\tvar err error
\tif bounded && offset.ReadSeq == meta.CurrentOffset.ReadSeq {
\t\tmessages, err = s.readCatchUpChain(meta, dirName, offset)
\t} else {
\t\tmessages, err = s.readForkedStream(meta, dirName, offset)
\t}""",
)

experiment = Path(__file__).with_name("catch-up-experiment.go").read_text()
if args.large:
    experiment = replace_once(experiment, "256 * 1024", "1024 * 1024")
    experiment = replace_once(experiment, "= 128", "= 512")
experiment_path.write_text(experiment)
handler_path.write_text(handler)
store_path.write_text(file_store)
