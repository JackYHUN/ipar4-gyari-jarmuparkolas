"""Export chapter QA stills from the same received snapshots as the video."""
import argparse
import json
from pathlib import Path

from video_render import load_capture, render, sha, title_image

CHAPTERS = ("1", "2", "3", "4", "5", "6", "6a", "6b", "6c", "7", "8", "9")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--capture", type=Path, required=True)
    parser.add_argument("--output", type=Path, help="Állóképmappa (alapértelmezés: a felvétel stills mappája).")
    args = parser.parse_args()
    _, frames, times = load_capture(args.capture)
    chapters = {}
    for label in CHAPTERS:
        frames_for_label = [frame for frame in frames if frame["phase"].startswith(f"{label}  ")]
        if not frames_for_label:
            raise ValueError(f"Hiányzó jelenet: {label}")
        chapters[label] = frames_for_label[len(frames_for_label) * 2 // 3]

    folder = args.output or args.capture / "stills"
    folder.mkdir(parents=True, exist_ok=False)
    receipt = {}
    intro = folder / "00-intro.png"
    title_image().save(intro)
    receipt[intro.name] = {"phase": "Nyitókép", "sha256": sha(intro)}
    for label, chosen in chapters.items():
        path = folder / f"0{label}-scene.png"
        render(chosen, chosen["capture_elapsed_s"], times[-1]).save(path)
        receipt[path.name] = {
            "capture_elapsed_s": chosen["capture_elapsed_s"],
            "run_id": chosen["state"]["run_id"],
            "world_seq": chosen["state"]["world"]["seq"],
            "phase": chosen["phase"],
            "sha256": sha(path),
        }
    outro = folder / "10-outro.png"
    title_image(True).save(outro)
    receipt[outro.name] = {"phase": "Zárókép", "sha256": sha(outro)}
    (folder / "index.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"status": "PASS", "stills": len(receipt), "folder": str(folder)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
