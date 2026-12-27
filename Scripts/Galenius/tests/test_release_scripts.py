"""Offline release script checks using local command stubs and fixture assets."""

import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SCRIPTS = Path(__file__).resolve().parents[1]
COMMIT = "a" * 40
SIDECAR = "browser-runner"
ANNOTATION = "uptime.galeniusnodes.com/images"


def sha256(contents):
    return hashlib.sha256(contents).hexdigest()


def write_json(path, value):
    path.write_text(json.dumps(value))


def stub_command(command, args):
    root = Path(os.environ["RELEASE_TEST_DIR"])
    manifest = json.loads((root / "release.json").read_text())
    with (root / "calls").open("a") as calls:
        print(command, *args, file=calls)

    if command == "curl":
        url, output = args[-3], Path(args[-1])
        manifest_url = "https://raw.githubusercontent.com/GaleniusNodes/oneuptime/galenius/deploy-state/release.json"
        asset_url = f"https://github.com/GaleniusNodes/oneuptime/releases/download/{manifest['release']}/"
        if url == manifest_url:
            output.write_bytes((root / "release.json").read_bytes())
        elif url.startswith(asset_url):
            output.write_bytes((root / url.removeprefix(asset_url)).read_bytes())
        elif url.startswith("https://uptime.galeniusnodes.com/"):
            output.write_text("Galenius Uptime")
        else:
            raise ValueError(url)
        return

    if command == "k3s":
        cache = root / "cache"
        if args == ["ctr", "--namespace", "k8s.io", "images", "list", "--quiet"]:
            print(cache.read_text(), end="")
        elif args[:5] == ["ctr", "--namespace", "k8s.io", "images", "import"]:
            image = json.load(sys.stdin)["image"]
            assert args[args.index("--base-name") + 1] == image.split("@")[0]
            if not ((root / "skip-sidecar-import").exists() and "browser-runner@" in image):
                with cache.open("a") as images:
                    print(image, file=images)
        else:
            raise ValueError(args)
        return

    if command == "helm":
        if args[:2] == ["get", "values"]:
            print("{}")
        elif args[0] == "template":
            overrides = json.loads(Path(args[-1]).read_text())
            assert overrides["image"]["overrides"] == manifest["images"]
        elif args[0] == "history":
            print('[{"status":"deployed","revision":5}]')
        elif args[0] == "rollback":
            assert args[2] == "5"
        elif args[0] != "upgrade":
            raise ValueError(args)
        return

    if command == "kubectl":
        if args[:2] == ["--namespace", "oneuptime"]:
            args = args[2:]
        if args[:2] == ["get", "nodes"]:
            print((root / "nodes").read_text())
        elif args[:2] == ["get", "node"]:
            annotation = (root / "node-annotation").read_text()
            print(json.dumps({"metadata": {"annotations": {ANNOTATION: annotation}}}))
        elif args[:2] == ["annotate", "node"]:
            key, value = args[-1].split("=", 1)
            assert key == ANNOTATION
            (root / "node-annotation").write_text(value)
        elif args[:2] == ["rollout", "status"]:
            return
        elif args[0] == "get" and args[1].startswith("deployment/oneuptime-"):
            workload = args[1].removeprefix("deployment/oneuptime-")
            component = {"worker": "app", "global-runner": "runner", "probe-one": "probe"}.get(workload, workload)
            containers = [{"name": component, "image": manifest["images"][component]}]
            if workload == "probe-one" and SIDECAR in manifest["images"]:
                image = (root / "live-sidecar").read_text()
                if image:
                    containers.append({"name": SIDECAR, "image": image})
            print(json.dumps({"spec": {"template": {"spec": {"containers": containers}}}}))
        else:
            raise ValueError(args)
        return

    raise ValueError(command)


class ReleaseScriptsTest(unittest.TestCase):
    def fixture(self, version):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        stub = bin_dir / "stub"
        stub.write_text(
            "#!/usr/bin/env python3\n"
            "import runpy, sys\n"
            f"module = runpy.run_path({str(Path(__file__).resolve())!r})\n"
            'module["stub_command"](module["Path"](sys.argv[0]).name, sys.argv[1:])\n'
        )
        stub.chmod(0o755)
        for command in ("curl", "k3s", "helm", "kubectl"):
            (bin_dir / command).symlink_to(stub.name)

        self.env = {
            "PATH": os.pathsep.join((str(bin_dir), os.defpath)),
            "GALENIUS_UPTIME_STATE_DIR": str(self.root / "rollout"),
            "GALENIUS_UPTIME_IMAGE_STATE_DIR": str(self.root / "staging"),
            "GALENIUS_UPTIME_NODE": "fixture",
            "RELEASE_TEST_DIR": str(self.root),
        }
        chart = self.root / "oneuptime-fixture.tgz"
        chart.write_bytes(b"fixture chart")
        components = ["app", "nginx", "probe", "runner"]
        if version == 3:
            components.append(SIDECAR)
        images = {
            component: f"ghcr.io/galeniusnodes/uptime-{component}@sha256:{index:064x}"
            for index, component in enumerate(components, start=1)
        }
        archives = {}
        for component, image in images.items():
            body = json.dumps({"image": image}).encode()
            split = [body[:20], body[20:]] if component == SIDECAR else [body]
            parts = []
            for index, part in enumerate(split):
                name = f"uptime-{component}.tar.part-{index:02d}"
                (self.root / name).write_bytes(part)
                parts.append({"name": name, "sha256": sha256(part)})
            archives[component] = parts
        manifest = {
            "version": version,
            "commit": COMMIT,
            "release": f"galenius-{COMMIT}",
            "chart": {"name": chart.name, "sha256": sha256(chart.read_bytes())},
            "images": images,
            "archives": archives,
        }
        write_json(self.root / "release.json", manifest)
        for name in ("cache", "calls", "node-annotation"):
            (self.root / name).touch()
        (self.root / "live-sidecar").write_text(images.get(SIDECAR, ""))
        self.set_nodes(self.node(), self.node(commit="", unschedulable=True))
        return manifest

    @staticmethod
    def node(commit=COMMIT, ready=True, unschedulable=False):
        return {
            "metadata": {"annotations": {ANNOTATION: commit}},
            "spec": {"unschedulable": unschedulable},
            "status": {"conditions": [{"type": "Ready", "status": "True" if ready else "False"}]},
        }

    def set_nodes(self, *nodes):
        write_json(self.root / "nodes", {"items": nodes})

    def run_script(self, *args, success=True):
        result = subprocess.run(
            [SCRIPTS / args[0], *args[1:]],
            check=False,
            capture_output=True,
            text=True,
            env=self.env,
        )
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        return result.stdout

    def calls(self):
        return (self.root / "calls").read_text()

    def test_both_versions_stage_and_roll_out(self):
        for version in (2, 3):
            with self.subTest(version=version):
                manifest = self.fixture(version)
                self.run_script("stage-images.sh")
                self.assertEqual(
                    set((self.root / "cache").read_text().splitlines()),
                    set(manifest["images"].values()),
                )
                self.assertEqual((self.root / "node-annotation").read_text(), COMMIT)
                calls = self.calls()
                self.run_script("stage-images.sh")
                self.assertNotIn("images import", self.calls()[len(calls):])
                self.assertNotIn("kubectl annotate", self.calls()[len(calls):])
                self.run_script("rollout.sh", "--plan")
                self.assertNotIn("helm upgrade", self.calls())
                self.run_script("rollout.sh")
                self.assertEqual((self.root / "rollout" / "applied").read_text().strip(), COMMIT)
                self.assertNotIn("helm rollback", self.calls())

    def test_both_scripts_reject_invalid_manifest_before_side_effects(self):
        for violation in ("version", "missing image", "missing archive", "wrong repository", "extra component"):
            with self.subTest(violation=violation):
                manifest = self.fixture(3)
                if violation == "version":
                    manifest["version"] = 4
                elif violation == "missing image":
                    del manifest["images"][SIDECAR]
                elif violation == "missing archive":
                    del manifest["archives"][SIDECAR]
                elif violation == "wrong repository":
                    manifest["images"][SIDECAR] = manifest["images"]["app"]
                elif violation == "extra component":
                    manifest["version"] = 2
                write_json(self.root / "release.json", manifest)
                self.run_script("stage-images.sh", success=False)
                self.run_script("rollout.sh", "--plan", success=False)
                self.assertTrue(all(call.startswith("curl ") for call in self.calls().splitlines()))

    def test_invalid_archive_cannot_annotate_node(self):
        for violation in ("part data", "part name", "part order", "missing imported digest"):
            with self.subTest(violation=violation):
                manifest = self.fixture(3)
                parts = manifest["archives"][SIDECAR]
                if violation == "part data":
                    (self.root / parts[0]["name"]).write_bytes(b"wrong contents")
                elif violation == "part name":
                    parts[0]["name"] = "uptime-app.tar.part-00"
                elif violation == "part order":
                    parts.reverse()
                elif violation == "missing imported digest":
                    (self.root / "skip-sidecar-import").touch()
                write_json(self.root / "release.json", manifest)
                self.run_script("stage-images.sh", success=False)
                self.assertNotIn("kubectl annotate", self.calls())

    def test_rollout_waits_for_ready_nodes_with_current_commit(self):
        for nodes in ((), (self.node(ready=False),), (self.node(commit="older"),)):
            with self.subTest(nodes=nodes):
                self.fixture(3)
                self.set_nodes(*nodes)
                self.assertIn("Waiting", self.run_script("rollout.sh"))
                self.assertNotIn("helm upgrade", self.calls())

    def test_rollout_rejects_bad_chart_checksum(self):
        manifest = self.fixture(3)
        (self.root / manifest["chart"]["name"]).write_bytes(b"wrong chart")
        self.run_script("rollout.sh", "--plan", success=False)
        self.assertNotIn("helm", self.calls())

    def test_rollout_rolls_back_missing_or_incorrect_sidecar(self):
        for image in ("", "ghcr.io/galeniusnodes/uptime-browser-runner:unverified"):
            with self.subTest(image=image):
                self.fixture(3)
                (self.root / "live-sidecar").write_text(image)
                self.run_script("rollout.sh", success=False)
                self.assertIn("helm rollback oneuptime 5", self.calls())
                self.assertTrue((self.root / "rollout" / "failed").is_file())
                self.assertFalse((self.root / "rollout" / "applied").exists())


if __name__ == "__main__":
    unittest.main()
