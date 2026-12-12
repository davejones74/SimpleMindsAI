"""
SimpleMindsAI compute-plane CLI.

    python -m sma.brain init    --config small --out data/models
    python -m sma.brain status  --out data/models
    python -m sma.brain train   --config small --parent v001 --out data/models
    python -m sma.brain eval    --version v001 --out data/models --corpus corpus.txt
    python -m sma.brain generate --version v002 --prompt "..."
    python -m sma.brain diff    --a v001 --b v002 --out data/models

Node invokes this as a subprocess. stdout carries exactly one JSON object;
stderr carries logs; a non-zero exit means failure and the caller must treat
the run as failed. There is deliberately no fallback path.

Phase 1 implements `init`, `status`, `train`, `eval`, `generate` and `diff`.
Phase 2 adds `preflight`, the read-only memory/portability budget that gates a
long run before it is started.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Sequence

from .store import PRUNE_DEFAULT_KEEP, RUNS_PRUNE_DEFAULT_KEEP, store_root

# The store root is resolved at *parse* time from SMA_STORE rather than at
# import time, so a caller or a test can change the environment and be
# honoured. Import-time capture would silently pin the wrong lineage.
DEFAULT_EXPORT = Path("data/exports")
DEFAULT_REPO_MODELS = Path("../models")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _python_code_fingerprint() -> Dict[str, Any]:
    """Hash the actual Python trainer source, not a version label."""
    package = Path(__file__).parent
    files = sorted(p for p in package.glob("*.py") if p.is_file())
    digest = hashlib.sha256()
    for path in files:
        digest.update(path.name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return {
        "version": "sma/python-trainer-fingerprint@1",
        "algorithm": "sha256",
        "files": [p.name for p in files],
        "fileCount": len(files),
        "digest": digest.hexdigest(),
    }


def _manifest_weight_fingerprint(manifest: Dict[str, Any]) -> str | None:
    tensors = (manifest or {}).get("tensorHashesAfterTraining", {}).get("tensors") \
        or (manifest or {}).get("tensors")
    if not tensors:
        return None
    entries = []
    for name in sorted(tensors):
        value = tensors[name]
        entries.append([name, value.get("dtype") if isinstance(value, dict) else None,
                        value.get("sha256") if isinstance(value, dict) else value])
    payload = {"tensorCount": len(entries), "entries": entries}
    return hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def _runtime_measurements() -> Dict[str, Any]:
    runtime: Dict[str, Any] = {}
    try:
        import resource
        runtime["peakRssKb"] = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    except Exception:
        runtime["peakRssKb"] = None
    try:
        import torch
        if torch.cuda.is_available():
            runtime["cudaMaxMemoryAllocatedBytes"] = int(torch.cuda.max_memory_allocated())
            runtime["cudaMaxMemoryReservedBytes"] = int(torch.cuda.max_memory_reserved())
    except Exception:
        pass
    return runtime


def _log(msg: str) -> None:
    print(f"[sma] {msg}", file=sys.stderr, flush=True)


def _emit(payload: Dict[str, Any]) -> None:
    """The single JSON object Node parses. Nothing else may reach stdout."""
    json.dump(payload, sys.stdout, indent=2, sort_keys=True, default=str)
    sys.stdout.write("\n")
    sys.stdout.flush()


TELEMETRY_SCHEMA = "sma/training-telemetry@1"
TELEMETRY_PREFIX = "__SMA_TELEMETRY__ "


def _emit_telemetry_line(payload: Dict[str, Any]) -> None:
    """Optional observational telemetry on stderr.

    stdout is reserved for the one final JSON object. A telemetry formatting or
    write failure must never fail the training run, so this stays best-effort.
    """
    try:
        line = json.dumps(payload, separators=(",", ":"), allow_nan=False, default=str)
        print(f"{TELEMETRY_PREFIX}{line}", file=sys.stderr, flush=True)
    except Exception:
        pass


# --------------------------------------------------------------------- init


def cmd_init(args: argparse.Namespace) -> Dict[str, Any]:
    from . import arch, proof, store

    root = Path(args.out)
    version = args.version or store.next_version(root)
    t0 = time.perf_counter()

    _log(f"init {version} from config {args.config!r} seed={args.seed}")

    # --- 1. config + tokenizer ONLY, before going offline ------------------
    fetch_info = proof.fetch_config_and_tokenizer(
        args.repo, root / "_reference" / version
    )
    _log(f"fetched {len(fetch_info['filesDownloaded'])} config/tokenizer files, 0 weight files")

    # --- 2. from here on, the Hub is unreachable -------------------------
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    offline_env = proof.assert_offline_build()

    # --- 3. random init ---------------------------------------------------
    model, config, sizes = arch.build_model(args.config, seed=args.seed)
    architecture = arch.architecture_report(args.config)

    _log(
        f"built {architecture['modelClass']} "
        f"{sizes['parametersUniqueByStorage']:,} params "
        f"({architecture['numHiddenLayers']}L d{architecture['hiddenSize']} "
        f"gqa {architecture['gqaRatio']}:1 head_dim {architecture['headDim']})"
    )

    # --- 4. structural audit ---------------------------------------------
    audit = proof.audit_from_pretrained_usage(Path(__file__).parent)
    if audit["violations"]:
        raise AssertionError(
            "pretrained-weight loads found in the model path: "
            + json.dumps(audit["violations"], indent=2)
        )
    _log(f"structural audit clean ({len(audit['calls'])} from_pretrained call(s), 0 violations)")

    manifest = proof.build_manifest(
        config_name=args.config,
        version=version,
        model=model,
        architecture=architecture,
        sizes=sizes,
        seed=args.seed,
        dtype=str(model.dtype).replace("torch.", ""),
        fetch_info=fetch_info,
        offline_env=offline_env,
        structural_audit=audit,
        repo=args.repo,
    )

    # --- 5. write the version atomically ---------------------------------
    with store.staging_dir(root, version) as tmp:
        model.save_pretrained(tmp, safe_serialization=True)
        try:
            from transformers import AutoTokenizer

            tok = AutoTokenizer.from_pretrained(fetch_info["localDir"])
            tok.save_pretrained(tmp)
        except Exception as exc:  # tokenizer is required for training
            raise RuntimeError(f"tokenizer save failed: {exc}") from exc

        store.write_json(tmp / "init-manifest.json", manifest)
        store.write_json(
            tmp / "provenance.json",
            {
                "schema": "sma/provenance@1",
                "version": version,
                "configName": args.config,
                "parentVersion": None,
                "trainingRunId": None,
                "initialisationType": "RANDOM",
                "pretrainedWeightsUsed": False,
                "architectureReferenceRepo": args.repo,
                "architecture": architecture,
                "sizes": sizes,
                "createdAt": manifest["createdAt"],
            },
        )

    store.commit_marker(
        root / version,
        {"configName": args.config, "parameterCount": sizes["parametersUniqueByStorage"]},
    )
    _log(f"committed {version}")

    summary = proof.manifest_summary(manifest)
    summary.update(
        ok=True,
        verb="init",
        version=version,
        checkpointPath=str(root / version),
        durationMs=int((time.perf_counter() - t0) * 1000),
        architecture=architecture,
        structuralAudit={"calls": len(audit["calls"]), "violations": 0},
    )
    return summary


# ------------------------------------------------------------------- status


def cmd_status(args: argparse.Namespace) -> Dict[str, Any]:
    from . import store

    root = Path(args.out)
    versions = []
    for name in store.list_versions(root):
        path = root / name
        manifest_path = path / "init-manifest.json"
        entry: Dict[str, Any] = {
            "version": name,
            "committed": store.is_committed(path),
            "hasTrainState": (path / "train-state.pt").exists(),
        }
        if manifest_path.exists():
            manifest = store.read_json(manifest_path)
            entry["manifest"] = manifest
            try:
                entry["artifactName"] = store.artifact_name(manifest)
            except ValueError as exc:
                entry["artifactName"] = None
                entry["artifactNameError"] = str(exc)
        versions.append(entry)

    return {
        "ok": True,
        "verb": "status",
        "root": str(root),
        "nextVersion": store.next_version(root),
        "versions": versions,
    }


# ------------------------------------------------------------- publication


def cmd_export(args: argparse.Namespace) -> Dict[str, Any]:
    """Copy a committed version out under its content-addressed name.

    This exists to move bytes to a machine without the repository. Serving --
    chat, eval, generate -- deliberately does not go through it; those load the
    immutable version directory, which is canonical. An export is a copy, and
    a second copy of the same weights is a second thing that can be wrong.
    """
    from . import store

    result = store.export_version(Path(args.out), args.version, Path(args.dest))
    _log(f"exported {result['sourceVersion']} -> {result['path']}")
    _log(f"  {result['bytes']:,} bytes, {len(result['files'])} files")
    return {"ok": True, "verb": "export", **result}


def cmd_verify_export(args: argparse.Namespace) -> Dict[str, Any]:
    from . import store

    result = store.verify_export(Path(args.path))
    if not result["ok"]:
        _log(f"FAILED: {len(result['failed'])} file(s) did not verify")
    return {"ok": result["ok"], "verb": "verify-export", **result}


def cmd_active(args: argparse.Namespace) -> Dict[str, Any]:
    """Show, set, or sync the deployment pointer and the git record mirror."""
    from . import store

    root = Path(args.out)
    result: Dict[str, Any] = {
        "ok": True,
        "verb": "active",
        "store": str(root),
        "mirror": args.models,
    }

    if args.sync:
        mirrored = [store.mirror_record(root, v, Path(args.models)) for v in store.list_versions(root)]
        result["mirrored"] = mirrored
        _log(f"mirrored {len(mirrored)} version record(s) into {args.models}")

    check = store.verify_mirror(root, Path(args.models))
    result["mirrorCheck"] = check
    if check["drifted"]:
        _log(f"WARNING: {len(check['drifted'])} mirrored file(s) differ from the store")

    if args.set_to:
        pointer = store.set_active(root, args.set_to)
        result["activated"] = pointer
        _log(f"active -> {pointer['version']} ({pointer['artifactName']})")
    else:
        current = store.active_version(root)
        result["activeVersion"] = current
        if current:
            try:
                result["artifactName"] = store.artifact_name_for_version(root, current)
            except (FileNotFoundError, ValueError):
                pass
        _log(f"active = {current or '(none set)'}")

    return result


def cmd_working(args: argparse.Namespace) -> Dict[str, Any]:
    """Show or set the durable cumulative-learning pointer.

    This pointer is never used for serving. `active` remains the only deployment
    pointer. A working version is a normal committed vNNN.
    """
    from . import store

    root = Path(args.out)
    extra: Dict[str, Any] = {}
    if getattr(args, "meta", None):
        extra = json.loads(args.meta)
    result: Dict[str, Any] = {
        "ok": True,
        "verb": "working",
        "store": str(root),
    }
    if getattr(args, "set_to", None):
        result["working"] = store.set_working(root, args.set_to, extra)
    elif getattr(args, "set_last_good", None):
        result["lastGood"] = store.set_working_last_good(root, args.set_last_good, extra)
    else:
        result["working"] = store.working_pointer(root)
        result["lastGood"] = store.working_last_good_pointer(root)
    result["workingVersion"] = (result.get("working") or {}).get("version")
    result["lastGoodVersion"] = (result.get("lastGood") or {}).get("version")
    _log(f"working = {result['workingVersion'] or '(none)'}; last-good = {result['lastGoodVersion'] or '(none)'}")
    return result


# ------------------------------------------------------------- preflight


def cmd_preflight(args: argparse.Namespace) -> Dict[str, Any]:
    """Phase 2: measure the machine and print the budget before any long run.

    Read-only by construction: it builds no model and touches no version. It
    exits non-zero when a check fails so a caller refuses to start a run the
    machine cannot finish, matching the one-JSON-object contract.
    """
    from . import preflight

    report = preflight.run_preflight(
        args.config,
        store_root=Path(args.out),
        optimizer=args.optimizer,
        storage_dtype=args.storage_dtype,
        compute_dtype=args.compute_dtype,
        micro_batch=args.micro_batch,
        seq_len=args.seq_len,
        grad_checkpointing=args.grad_checkpointing,
        resume_from=args.resume_from,
        allow_cross_vendor=args.allow_cross_vendor,
        include_bf16_probe=not args.counts_only,
    )

    mem = report["memory"]
    _log(
        f"preflight {args.config} on {report['backend']}: "
        f"resident {mem['resident']['human']}, checkpoint {mem['checkpoint']['totalHuman']}"
    )
    for c in report["checks"]:
        flag = "ok" if c["ok"] else "WARN" if c["ok"] is None else "FAIL"
        _log(f"  [{flag}] {c['name']}: {c['detail']}")

    report["exitCode"] = 0 if report["ok"] else 1
    return report


# ------------------------------------------------------------- not yet here


def _resolve_device(requested: str) -> str:
    import torch

    if requested == "auto":
        return "cuda" if torch.cuda.is_available() else "cpu"
    return requested


def _validate_run_id(run_id: Optional[str]) -> Optional[str]:
    """Validate the caller-supplied run id before it is written to provenance.

    The Node orchestration plane owns the training-run identity and passes it in
    so the committed checkpoint can be linked back to the ledger. It is written
    into provenance BEFORE the commit marker, so a committed version can never be
    linked to the wrong run. Reject anything that is not a short, safe token.
    """
    if run_id is None:
        return None
    import re

    node_run_id = str(run_id).strip()
    if not node_run_id:
        raise ValueError("run-id must be a non-empty string")
    if not re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", node_run_id):
        raise ValueError(
            "run-id must match [A-Za-z0-9._:-]{1,128} "
            f"(got {node_run_id!r})"
        )
    return node_run_id



def _optimizer_check_error(code: str, error: str, parent: str, **extra: Any) -> Dict[str, Any]:
    return {
        "ok": False,
        "verb": "optimizer-check",
        "code": code,
        "error": error,
        "parentVersion": parent,
        **extra,
    }


def _rng_probe(state: Dict[str, Any]) -> Dict[str, Any]:
    """Exercise restore_rng_state on the real APIs, then restore the process.

    The caller must treat any exception as a hard validation failure. The
    finally block guarantees that a malformed test state cannot leave the
    process RNG changed.
    """
    import torch

    from . import train as train_mod

    before = train_mod._jsonable_rng(train_mod.capture_rng_state())
    try:
        train_mod.restore_rng_state(state)
        restored = train_mod._jsonable_rng(train_mod.capture_rng_state())
    finally:
        train_mod.restore_rng_state(before)
    after = train_mod._jsonable_rng(train_mod.capture_rng_state())
    return {
        "restored": restored,
        "processUnperturbed": before == after,
        "cudaAvailable": bool(torch.cuda.is_available()),
    }


def _preferred_train_state_path(root: Path, parent: str) -> Path:
    """Prefer an explicitly approved fresh state over a parent's historical state."""
    fresh = root / "_runs" / f"{parent}.fresh.train-state.pt"
    if fresh.is_file():
        return fresh
    return root / "_runs" / f"{parent}.train-state.pt"


def _validate_fresh_train_state(blob: Dict[str, Any], parent: str, parent_dir: Path) -> Dict[str, Any]:
    """Fail closed unless this is an explicitly approved zero-step fresh state."""
    import torch

    fresh = blob.get("freshInit") if isinstance(blob, dict) else None
    if not isinstance(fresh, dict):
        raise ValueError("fresh state marker is missing")
    if fresh.get("schema") != "sma/fresh-init@1" or fresh.get("type") != "fresh-optimizer-rng":
        raise ValueError("fresh state marker has the wrong schema/type")
    if fresh.get("parentVersion") != parent:
        raise ValueError(f"fresh state parentVersion {fresh.get('parentVersion')} != {parent}")
    model_path = parent_dir / "model.safetensors"
    if not model_path.is_file():
        raise ValueError(f"parent model is missing: {model_path}")
    expected_hash = _sha256_file(model_path)
    if fresh.get("parentModelSha256") != expected_hash:
        raise ValueError("fresh state parentModelSha256 does not match parent model")
    if fresh.get("historicalStateRejected") is not True:
        raise ValueError("fresh state does not record rejection of historical optimizer state")
    if blob.get("stepsCompleted") != 0 or blob.get("checkpointStepsCompleted") != 0:
        raise ValueError("fresh state must start at step zero")
    optimizer = blob.get("optimizer")
    state = optimizer.get("state") if isinstance(optimizer, dict) else None
    if not isinstance(state, dict) or not state:
        raise ValueError("fresh state has no optimizer moments")
    for index, entry in state.items():
        if not isinstance(entry, dict):
            raise ValueError(f"fresh optimizer state entry {index} is malformed")
        step = entry.get("step")
        step_value = float(step.item()) if hasattr(step, "item") else float(step)
        if step_value != 0.0:
            raise ValueError(f"fresh optimizer state entry {index} starts at step {step_value}")
        for field in ("exp_avg", "exp_avg_sq"):
            tensor = entry.get(field)
            if tensor is None or not hasattr(tensor, "count_nonzero"):
                raise ValueError(f"fresh optimizer state entry {index} is missing {field}")
            if int(torch.count_nonzero(tensor)) != 0:
                raise ValueError(f"fresh optimizer state entry {index} has non-zero {field}")
    if not isinstance(blob.get("rngState"), dict):
        raise ValueError("fresh state has no RNG state")
    return fresh


def cmd_init_state(args: argparse.Namespace) -> Dict[str, Any]:
    """Create a new zero-step optimizer/RNG state from an immutable parent.

    This writes a new sidecar artifact only. It never writes the parent's
    directory, model, or historical train-state, and never changes pointers.
    """
    from transformers import AutoModelForCausalLM

    from . import store, train as train_mod

    root = Path(args.out)
    parent = args.parent
    parent_dir = store.version_path(root, parent)
    if not store.is_committed(parent_dir):
        raise FileNotFoundError(f"parent {parent} is not committed ({parent_dir})")
    model_path = parent_dir / "model.safetensors"
    if not model_path.is_file():
        raise FileNotFoundError(f"parent {parent} has no model.safetensors")
    output = Path(args.output) if args.output else root / "_runs" / f"{parent}.fresh.train-state.pt"
    if output.exists():
        raise FileExistsError(f"refusing to overwrite existing fresh state: {output}")

    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    model = AutoModelForCausalLM.from_pretrained(parent_dir, dtype="auto").float()
    cfg = train_mod.TrainConfig(
        learningRate=args.lr,
        steps=1,
        sequenceLength=args.seq_len,
        microBatchSize=args.micro_batch,
        gradAccumSteps=args.grad_accum,
        warmupSteps=args.warmup,
        weightDecay=args.weight_decay,
        betas=tuple(args.betas),
        eps=args.eps,
        validationBlocks=args.val_blocks,
        seed=args.seed,
        computeDtype=args.compute_dtype,
        documentBoundary=args.document_boundary,
        validationPolicy=args.validation_policy,
        allowLegacyValidation=args.allow_legacy_validation,
        requireProspectiveValidation=args.require_prospective_validation,
    )
    cfg.validate()
    state = train_mod.create_fresh_train_state(
        model=model,
        cfg=cfg,
        parent_version=parent,
        parent_model_sha256=_sha256_file(model_path),
    )
    state["freshInit"]["artifactPath"] = str(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    tmp = output.with_name(output.name + ".tmp")
    import torch
    torch.save(state, tmp)
    os.replace(tmp, output)
    artifact_hash = _sha256_file(output)
    metadata = {
        "schema": "sma/fresh-training-state@1",
        "createdAt": state["freshInit"]["createdAt"],
        "artifactPath": str(output),
        "artifactSha256": artifact_hash,
        "parentVersion": parent,
        "parentModelSha256": state["freshInit"]["parentModelSha256"],
        "optimizerSteps": 0,
        "checkpointStepsCompleted": 0,
        "orderPolicy": state["freshInit"]["orderPolicy"],
        "orderSeed": state["freshInit"]["orderSeed"],
        "orderHash": state["freshInit"]["orderHash"],
        "rngStateSha256": state["freshInit"]["rngInitialization"]["rngStateSha256"],
        "optimizerStateSha256": state["freshInit"]["optimizerStateSha256"],
        "historicalStateRejected": True,
        "historicalStateReason": state["freshInit"]["historicalStateReason"],
        "optimizerConfig": state["config"],
    }
    meta_path = output.with_suffix(".json")
    meta_tmp = meta_path.with_name(meta_path.name + ".tmp")
    meta_tmp.write_text(json.dumps(metadata, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    os.replace(meta_tmp, meta_path)
    return {"ok": True, "verb": "init-state", "state": str(output), "metadata": str(meta_path), "artifactSha256": artifact_hash, "freshInit": state["freshInit"]}


def cmd_optimizer_check(args: argparse.Namespace) -> Dict[str, Any]:
    """Validate an explicit parent's optimizer continuation state, read-only.

    This is deliberately separate from `train`: the Node lifecycle calls it
    before snapshot creation so a missing, corrupt, or shape-incompatible state
    cannot consume fresh material or create a run. It never writes a pointer or
    checkpoint and never falls back to another version's state.
    """
    from transformers import AutoModelForCausalLM

    from . import store, train as train_mod

    root = Path(args.out)
    parent = args.parent
    parent_dir = store.version_path(root, parent)
    if not store.is_committed(parent_dir):
        return _optimizer_check_error(
            "OPTIMIZER_PARENT_NOT_COMMITTED",
            f"parent {parent} is not committed ({parent_dir})",
            parent,
        )
    optimizer_path = _preferred_train_state_path(root, parent)
    if not optimizer_path.is_file():
        return _optimizer_check_error(
            "OPTIMIZER_STATE_MISSING",
            f"required optimizer state is missing for parent {parent}: {optimizer_path}",
            parent,
            optimizerPath=str(optimizer_path),
        )
    try:
        blob = train_mod.load_train_state(optimizer_path)
    except Exception as exc:  # noqa: BLE001 - report the concrete load failure
        return _optimizer_check_error(
            "OPTIMIZER_STATE_CORRUPT",
            f"optimizer state for parent {parent} cannot be loaded: {exc}",
            parent,
            optimizerPath=str(optimizer_path),
        )
    fresh_init = blob.get("freshInit") if isinstance(blob, dict) else None
    fresh_expected = optimizer_path.name.endswith(".fresh.train-state.pt")
    if fresh_expected and fresh_init is None:
        return _optimizer_check_error(
            "FRESH_STATE_INVALID",
            f"fresh state for parent {parent} is missing its freshInit marker",
            parent,
            optimizerPath=str(optimizer_path),
        )
    if fresh_init is not None:
        try:
            fresh_init = _validate_fresh_train_state(blob, parent, parent_dir)
        except Exception as exc:
            return _optimizer_check_error(
                "FRESH_STATE_INVALID",
                f"fresh state for parent {parent} is invalid: {exc}",
                parent,
                optimizerPath=str(optimizer_path),
            )
    optimizer_state = blob.get("optimizer") if isinstance(blob, dict) else None
    if not isinstance(optimizer_state, dict):
        return _optimizer_check_error(
            "OPTIMIZER_STATE_MISSING",
            f"optimizer state for parent {parent} has no optimizer mapping",
            parent,
            optimizerPath=str(optimizer_path),
        )
    state = optimizer_state.get("state")
    groups = optimizer_state.get("param_groups")
    steps = blob.get("stepsCompleted")
    if not isinstance(state, dict) or not state:
        return _optimizer_check_error(
            "OPTIMIZER_STATE_MISSING",
            f"optimizer state for parent {parent} has an empty state mapping",
            parent,
            optimizerPath=str(optimizer_path),
        )
    if not isinstance(groups, list) or not groups:
        return _optimizer_check_error(
            "OPTIMIZER_STATE_INCOMPATIBLE",
            f"optimizer state for parent {parent} has no parameter groups",
            parent,
            optimizerPath=str(optimizer_path),
        )
    if not isinstance(steps, int) or isinstance(steps, bool) or steps < 0:
        return _optimizer_check_error(
            "OPTIMIZER_STATE_INCOMPATIBLE",
            f"optimizer state for parent {parent} has no valid stepsCompleted counter",
            parent,
            optimizerPath=str(optimizer_path),
        )

    model_path = parent_dir / "model.safetensors"
    if not model_path.is_file():
        return _optimizer_check_error(
            "OPTIMIZER_MODEL_MISSING",
            f"parent {parent} has no model.safetensors to validate against",
            parent,
            optimizerPath=str(optimizer_path),
        )
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    try:
        model = AutoModelForCausalLM.from_pretrained(parent_dir, dtype="auto")
    except Exception as exc:  # noqa: BLE001
        return _optimizer_check_error(
            "OPTIMIZER_MODEL_INCOMPATIBLE",
            f"parent model {parent} cannot be loaded for optimizer validation: {exc}",
            parent,
            optimizerPath=str(optimizer_path),
        )

    named = list(model.named_parameters())
    decay = [param for _, param in named if param.ndim >= 2]
    no_decay = [param for _, param in named if param.ndim < 2]
    ordered = decay + no_decay
    indices: List[int] = []
    for group in groups:
        if not isinstance(group, dict) or not isinstance(group.get("params"), list):
            del model
            return _optimizer_check_error(
                "OPTIMIZER_STATE_INCOMPATIBLE",
                f"optimizer state for parent {parent} has an invalid parameter group",
                parent,
                optimizerPath=str(optimizer_path),
            )
        for index in group["params"]:
            if not isinstance(index, int) or isinstance(index, bool):
                del model
                return _optimizer_check_error(
                    "OPTIMIZER_STATE_INCOMPATIBLE",
                    f"optimizer state for parent {parent} has a non-integer parameter index",
                    parent,
                    optimizerPath=str(optimizer_path),
                )
            indices.append(index)
    if sorted(indices) != list(range(len(ordered))):
        del model
        return _optimizer_check_error(
            "OPTIMIZER_STATE_INCOMPATIBLE",
            f"optimizer parameter groups do not match parent {parent}'s {len(ordered)} parameters",
            parent,
            optimizerPath=str(optimizer_path),
        )

    for raw_index, entry in state.items():
        try:
            index = int(raw_index)
        except (TypeError, ValueError):
            del model
            return _optimizer_check_error(
                "OPTIMIZER_STATE_INCOMPATIBLE",
                f"optimizer state for parent {parent} has a non-integer state key",
                parent,
                optimizerPath=str(optimizer_path),
            )
        if index < 0 or index >= len(ordered) or not isinstance(entry, dict):
            del model
            return _optimizer_check_error(
                "OPTIMIZER_STATE_INCOMPATIBLE",
                f"optimizer state for parent {parent} references an unknown parameter {index}",
                parent,
                optimizerPath=str(optimizer_path),
            )
        for field in ("exp_avg", "exp_avg_sq"):
            tensor = entry.get(field)
            if tensor is None or not hasattr(tensor, "shape") or tuple(tensor.shape) != tuple(ordered[index].shape):
                del model
                return _optimizer_check_error(
                    "OPTIMIZER_STATE_INCOMPATIBLE",
                    f"optimizer {field} for parameter {index} does not match parent {parent}",
                    parent,
                    optimizerPath=str(optimizer_path),
                )
        if "step" not in entry:
            del model
            return _optimizer_check_error(
                "OPTIMIZER_STATE_INCOMPATIBLE",
                f"optimizer state for parent {parent} is missing a step counter",
                parent,
                optimizerPath=str(optimizer_path),
            )
    if len(state) != len(ordered):
        del model
        return _optimizer_check_error(
            "OPTIMIZER_STATE_INCOMPATIBLE",
            f"optimizer state for parent {parent} covers {len(state)} of {len(ordered)} parameters",
            parent,
            optimizerPath=str(optimizer_path),
        )

    del model
    rng_state = blob.get("rngState")
    rng_present = isinstance(rng_state, dict) and {"python", "numpy", "torch"} <= set(rng_state)
    rng_requested = bool(getattr(args, "carry_rng_state", False))
    rng_validated = False
    rng_source_sha = None
    if rng_requested:
        if not rng_present:
            return _optimizer_check_error(
                "RNG_STATE_INVALID",
                f"RNG carry was requested but parent {parent} has no complete RNG state",
                parent,
                optimizerPath=str(optimizer_path),
                rngStateRequested=True,
                rngStatePresent=False,
            )
        if "torchCuda" in rng_state:
            import torch
            if not torch.cuda.is_available():
                return _optimizer_check_error(
                    "RNG_STATE_UNSUPPORTED",
                    f"parent {parent} has CUDA RNG state but this runtime has no CUDA",
                    parent,
                    optimizerPath=str(optimizer_path),
                    rngStateRequested=True,
                    rngStatePresent=True,
                )
        try:
            probe = _rng_probe(rng_state)
            if probe["restored"] != rng_state:
                raise ValueError("restored RNG state does not match the saved state")
            if not probe["processUnperturbed"]:
                raise ValueError("RNG validation changed the process RNG state")
        except Exception as exc:  # noqa: BLE001
            return _optimizer_check_error(
                "RNG_STATE_INVALID",
                f"RNG state for parent {parent} cannot be restored: {exc}",
                parent,
                optimizerPath=str(optimizer_path),
                rngStateRequested=True,
                rngStatePresent=True,
            )
        rng_validated = True
        rng_source_sha = hashlib.sha256(
            json.dumps(rng_state, sort_keys=True).encode("utf-8")
        ).hexdigest()

    step_summary = train_mod.optimizer_step_summary(optimizer_state)
    return {
        "ok": True,
        "verb": "optimizer-check",
        "parentVersion": parent,
        "parentPath": str(parent_dir),
        "optimizerPath": str(optimizer_path),
        "optimizerSha256": _sha256_file(optimizer_path),
        "optimizerSteps": steps,
        "localStepsCompleted": steps,
        **step_summary,
        "optimizerStepSemantics": {
            "localStepsCompleted": steps,
            "adamwStepCounter": step_summary["adamwStepCounter"],
            "adamwStepCounterConsistent": step_summary["adamwStepCounterConsistent"],
        },
        "stateTensors": len(state),
        "paramGroups": len(groups),
        "modelParameters": len(ordered),
        "rngStateRequested": rng_requested,
        "rngStatePresent": rng_present,
        "rngStateValidated": rng_validated,
        "rngStateSourceVersion": parent if rng_requested else None,
        "rngStateSourceSha256": rng_source_sha,
        "rngStateSha256": rng_source_sha,
        "availableFields": ["optimizer"] + (["rngState"] if rng_present else []),
        "notCarriedFields": ["order", "cursor"],
        "freshInit": fresh_init,
    }


def cmd_train(args: argparse.Namespace) -> Dict[str, Any]:
    """Phase 1 check 5: real optimization, published atomically or not at all.

    The run holds the store's exclusive run lock for the version it writes (and
    for the version it resumes from, if any), so a concurrent `prune-runs`
    cannot delete resume state out from under a live run. This is the lock
    pruning honours; it is released on clean exit and on exception.
    """
    from contextlib import ExitStack

    from . import store

    root = Path(args.out)
    # The allocation is claimed DURABLY before anything is built, so a crash at
    # any later point still leaves the number taken: the next run cannot collide
    # with it, and the published lineage keeps the gap that records the attempt.
    node_run_id = _validate_run_id(getattr(args, "run_id", None))
    version = args.version or store.allocate_version(root, run_id=node_run_id)
    with ExitStack() as stack:
        stack.enter_context(store.run_lock(root, version))
        resume_from = getattr(args, "resume_from", None)
        if resume_from:
            stack.enter_context(store.run_lock(root, resume_from))
        return _cmd_train_locked(args, root, version, node_run_id)


def _cmd_train_locked(args: argparse.Namespace, root: Path, version: str, node_run_id) -> Dict[str, Any]:
    from transformers import AutoModelForCausalLM, AutoTokenizer

    from . import proof, store, train as train_mod

    parent = args.parent
    parent_dir = store.version_path(root, parent)
    if not store.is_committed(parent_dir):
        raise FileNotFoundError(
            f"parent {parent} is not committed ({parent_dir}); refusing to train from it"
        )
    # Versions are immutable and append-only: every run publishes a NEW vNNN.
    # Reusing the parent version would make staging_dir collide with the parent's
    # committed directory (FileExistsError). Continuous cycles therefore produce
    # v007, v008, … rather than overwriting one checkpoint.
    device = _resolve_device(args.device)
    t0 = time.perf_counter()
    _log(
        f"train {version} from {parent} on {device} for {args.steps} step(s)"
        + (f" node-run {node_run_id}" if node_run_id else "")
    )

    telemetry_seq = {"value": 0}
    telemetry_session = str(node_run_id or version)
    try:
        telemetry_interval_ms = int(os.environ.get("SMA_TELEMETRY_INTERVAL_MS", "1000"))
    except ValueError:
        telemetry_interval_ms = 1000
    layer_activity_enabled = os.environ.get("SMA_LAYER_ACTIVITY", "").lower() in {"1", "true", "yes", "on"}
    try:
        layer_activity_interval_ms = int(os.environ.get("SMA_LAYER_ACTIVITY_INTERVAL_MS", "2000"))
    except ValueError:
        layer_activity_interval_ms = 2000

    def emit_telemetry(event: Dict[str, Any]) -> None:
        """Add session identity/sequence once, then hand off to the root writer."""
        telemetry_seq["value"] += 1
        payload = {
            "schema": TELEMETRY_SCHEMA,
            "sessionId": telemetry_session,
            "version": version,
            "parentVersion": parent,
            "seq": telemetry_seq["value"],
            "at": int(time.time() * 1000),
            **event,
        }
        _emit_telemetry_line(payload)

    # Our own checkpoint on local disk. The audit allows a filesystem path and
    # forbids a Hub id, which is exactly this case.
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"

    tokenizer = AutoTokenizer.from_pretrained(parent_dir)
    tokenizer_file = parent_dir / "tokenizer.json"
    if not tokenizer_file.is_file():
        raise FileNotFoundError(f"parent has no tokenizer.json: {tokenizer_file}")

    # Load straight into fp32: the parent is bf16 and upcasting is lossless, and
    # this avoids loading-then-converting.
    model = AutoModelForCausalLM.from_pretrained(parent_dir, dtype="auto")
    # Promote to fp32 masters *before* snapshotting. Diffing bf16 against fp32
    # would show every parameter as changed purely from dtype rounding, and check 7
    # would pass without a single real update.
    model = model.float()

    audit = proof.audit_from_pretrained_usage(Path(__file__).parent)
    if audit["violations"]:
        raise AssertionError(
            "pretrained-weight loads found in the model path: "
            + json.dumps(audit["violations"], indent=2)
        )

    from . import data as data_mod

    documents = data_mod.load_documents([Path(p) for p in args.corpus])
    _log(f"ingested {len(documents)} document(s) from {len(args.corpus)} path(s)")

    # Check 7 baselines, taken on the same fp32 masters the optimizer will update.
    before_params = train_mod.named_parameter_snapshots(model)
    before_buffers = train_mod.named_buffer_snapshots(model)
    _log(f"snapshotted {len(before_params)} parameters and {len(before_buffers)} buffers")

    cfg = train_mod.TrainConfig(
        learningRate=args.lr,
        steps=args.steps,
        sequenceLength=args.seq_len,
        microBatchSize=args.micro_batch,
        gradAccumSteps=args.grad_accum,
        warmupSteps=args.warmup,
        gradClip=None if args.grad_clip <= 0 else args.grad_clip,
        validationBlocks=args.val_blocks,
        seed=args.seed,
        computeDtype=args.compute_dtype,
        documentBoundary=getattr(args, "document_boundary", "separator"),
        validationPolicy=getattr(args, "validation_policy", "document-source-disjoint"),
        allowLegacyValidation=getattr(args, "allow_legacy_validation", False),
        requireProspectiveValidation=getattr(args, "require_prospective_validation", False),
        logEvery=args.log_every,
        spikeFactor=args.spike_factor,
        maxSpikeConsecutive=args.spike_consecutive,
        evalEvery=args.eval_every,
    )
    cfg.validate()

    resume_state = None
    optimizer_state = None
    carry_optimizer_state = None
    carry_optimizer_from = None
    carry_rng_state = None
    rng_state_requested = bool(getattr(args, "carry_rng_state", False))
    rng_state_present = False
    rng_state_restored = False
    rng_state_source_sha = None
    legacy_reset_reason = None
    if getattr(args, "carry_optimizer", False):
        if args.resume_from:
            raise ValueError("--carry-optimizer and --resume-from are mutually exclusive")
        carry_path = _preferred_train_state_path(root, parent)
        require_parent_optimizer = bool(getattr(args, "require_parent_optimizer", False))
        fresh_expected = carry_path.name.endswith(".fresh.train-state.pt")
        if carry_path.is_file():
            try:
                blob = train_mod.load_train_state(carry_path)
                fresh_init = blob.get("freshInit") if isinstance(blob, dict) else None
                if fresh_expected and fresh_init is None:
                    raise ValueError("fresh state is missing its freshInit marker")
                if fresh_init is not None:
                    fresh_init = _validate_fresh_train_state(blob, parent, store.version_path(root, parent))
                optimizer_blob = blob.get("optimizer")
                if not isinstance(optimizer_blob, dict) or not optimizer_blob.get("state") or not optimizer_blob.get("param_groups"):
                    raise ValueError("optimizer state has no state/param_groups")
            except Exception as exc:
                if fresh_expected:
                    raise ValueError(
                        f"approved fresh state for parent {parent} is invalid: {exc}"
                    ) from exc
                if require_parent_optimizer:
                    raise ValueError(
                        f"required optimizer state for parent {parent} is corrupt or incompatible: {exc}"
                    ) from exc
                legacy_reset_reason = f"optimizer state is corrupt or unusable: {exc}"
                _log(f"optimizer state for working parent {parent} is unusable ({exc}); starting a fresh optimizer")
            else:
                if fresh_init is not None:
                    carry_optimizer_state = optimizer_blob
                    carry_optimizer_from = parent
                    if getattr(args, "carry_rng_state", False):
                        rng = blob.get("rngState")
                        if isinstance(rng, dict) and {"python", "numpy", "torch"} <= set(rng):
                            carry_rng_state = rng
                            rng_state_present = True
                            rng_state_source_sha = hashlib.sha256(
                                json.dumps(rng, sort_keys=True).encode("utf-8")
                            ).hexdigest()
                    _log(f"carrying approved fresh optimizer/RNG state from {carry_path}")
                else:
                    parent_state = None
                    parent_state_error = None
                    try:
                        parent_state = store.read_json(store.version_path(root, parent) / "train-state.json")
                    except Exception as exc:
                        parent_state_error = str(exc)
                    legacy_reason = train_mod.legacy_checkpoint_state_mismatch(parent_state)
                    if parent_state_error is not None or not isinstance(parent_state, dict):
                        legacy_reason = (
                            f"parent train-state.json is missing or unreadable: "
                            f"{parent_state_error or 'not a JSON object'}"
                        )
                    if legacy_reason:
                        if require_parent_optimizer:
                            raise ValueError(
                                f"required optimizer state for parent {parent} is legacy-misaligned: {legacy_reason}"
                            )
                        legacy_reset_reason = legacy_reason
                        _log(
                            f"working parent {parent} has legacy checkpoint/optimizer misalignment "
                            f"({legacy_reason}); starting a fresh optimizer and RNG state"
                        )
                    else:
                        carry_optimizer_state = optimizer_blob
                        carry_optimizer_from = parent
                        if getattr(args, "carry_rng_state", False):
                            rng = blob.get("rngState")
                            if isinstance(rng, dict) and {"python", "numpy", "torch"} <= set(rng):
                                carry_rng_state = rng
                                rng_state_present = True
                                rng_state_source_sha = hashlib.sha256(
                                    json.dumps(rng, sort_keys=True).encode("utf-8")
                                ).hexdigest()
                        _log(f"carrying optimizer moments from parent {parent}")
        elif require_parent_optimizer:
            raise ValueError(f"required optimizer state is missing for parent {parent}: {carry_path}")
        else:
            legacy_reset_reason = "no optimizer state file for the working parent"
            _log(f"no optimizer state for working parent {parent}; starting a fresh optimizer")
        if legacy_reset_reason is not None:
            # Nothing from the legacy checkpoint is safe to carry. Report the
            # request as reset rather than claiming a successful RNG carry.
            rng_state_requested = False
        if rng_state_requested and carry_rng_state is None:
            raise train_mod.RNGStateError(
                f"RNG carry was requested but parent {parent} has no valid RNG state"
            )

    if args.resume_from:
        # Both halves are needed: the JSON carries the config/dataset identity the
        # guard checks, the pickle carries the optimizer moments. Neither alone can
        # resume, and silently resuming without the moments would restart AdamW's
        # accumulators from zero.
        resume_json = store.read_json(
            store.version_path(root, args.resume_from) / "train-state.json"
        )
        resume_blob_path = root / "_runs" / f"{args.resume_from}.train-state.pt"
        if not resume_blob_path.is_file():
            raise FileNotFoundError(
                f"no resume state for {args.resume_from} at {resume_blob_path}"
            )
        resume_legacy = train_mod.legacy_checkpoint_state_mismatch(resume_json)
        if resume_legacy:
            raise ValueError(
                f"refusing to resume {args.resume_from}: {resume_legacy}"
            )
        blob = train_mod.load_train_state(resume_blob_path)
        resume_state = resume_json
        optimizer_state = blob["optimizer"]
        _log(
            f"resuming {args.resume_from} from step {resume_json['stepsCompleted']} "
            f"({len(blob['optimizer']['state'])} optimizer tensors)"
        )

    parent_optimizer_summary = train_mod.optimizer_step_summary(carry_optimizer_state) if carry_optimizer_state is not None else None
    parent_optimizer_sha = train_mod.optimizer_state_digest(carry_optimizer_state) if carry_optimizer_state is not None else None
    try:
        result, train_state, optimizer = train_mod.train(
            model=model,
            tokenizer=tokenizer,
            documents=documents,
            cfg=cfg,
            parent_version=parent,
            new_version=version,
            tokenizer_path=tokenizer_file,
            device=device,
            resume=resume_state,
            optimizer_state=optimizer_state,
            carry_optimizer_state=carry_optimizer_state,
            carry_rng_state=carry_rng_state,
            log=_log,
            telemetry=emit_telemetry,
            telemetry_interval_ms=telemetry_interval_ms,
            layer_activity_enabled=layer_activity_enabled,
            layer_activity_interval_ms=layer_activity_interval_ms,
            select_best=getattr(args, "select_best", True),
        )
    except train_mod.RNGStateError as exc:
        _log(f"RNG STATE INVALID, nothing published: {exc}")
        emit_telemetry({"type": "failed", "kind": "rng_state_invalid", "error": str(exc)})
        return {
            "ok": False,
            "verb": "train",
            "published": False,
            "parentVersion": parent,
            "error": str(exc),
            "kind": "rng_state_invalid",
            "code": "RNG_STATE_INVALID",
            "carryRngState": rng_state_requested,
            "rngStatePresent": rng_state_present,
            "rngStateRestored": False,
            "rngStateUnconfirmed": False,
            "rngStateSourceVersion": parent if rng_state_requested else None,
            "rngStateSourceSha256": rng_state_source_sha,
        }
    except train_mod.NumericalFailure as exc:
        # Invariant 9: a failed run must never become the active brain. Nothing has
        # been written yet, so there is nothing to roll back.
        _log(f"GUARD TRIPPED, nothing published: {exc}")
        emit_telemetry({"type": "failed", "kind": "numerical_failure", "error": str(exc)})
        return {
            "ok": False,
            "verb": "train",
            "published": False,
            "parentVersion": parent,
            "error": str(exc),
            "kind": "numerical_failure",
        }
    except data_mod.InsufficientValidationError as exc:
        _log(f"INSUFFICIENT VALIDATION, nothing published: {exc}")
        emit_telemetry({"type": "failed", "kind": "insufficient_validation", "error": str(exc)})
        return {
            "ok": False,
            "verb": "train",
            "published": False,
            "parentVersion": parent,
            "error": str(exc),
            "kind": "insufficient_validation",
            "code": "INSUFFICIENT_VALIDATION",
        }
    except data_mod.InsufficientCorpusError as exc:
        # Too little reviewed material for the chosen --seq-len. This is an
        # operator condition, not a training fault: nothing has been written, so
        # a continuous job can wait for more material rather than fail a run.
        _log(f"INSUFFICIENT CORPUS, nothing published: {exc}")
        emit_telemetry({"type": "failed", "kind": "insufficient_corpus", "error": str(exc)})
        return {
            "ok": False,
            "verb": "train",
            "published": False,
            "parentVersion": parent,
            "error": str(exc),
            "kind": "insufficient_corpus",
            "code": "INSUFFICIENT_CORPUS",
        }
    except train_mod.TrainingStepsBelowMinimum as exc:
        _log(f"INSUFFICIENT TRAINING STEPS, nothing published: {exc}")
        emit_telemetry({"type": "failed", "kind": "insufficient_training_steps", "error": str(exc)})
        return {
            "ok": False,
            "verb": "train",
            "published": False,
            "parentVersion": parent,
            "error": str(exc),
            "kind": "insufficient_training_steps",
            "code": "INSUFFICIENT_TRAINING_STEPS",
        }

    if rng_state_requested and carry_rng_state is not None:
        rng_state_restored = True

    post_optimizer_state = optimizer.state_dict()
    post_optimizer_summary = train_mod.optimizer_step_summary(post_optimizer_state)
    if not post_optimizer_summary["adamwStepCounterConsistent"]:
        raise train_mod.OptimizerStateError(
            f"post-training AdamW counters are inconsistent: {post_optimizer_summary['adamwStepCounterValues']}"
        )
    post_optimizer_sha = train_mod.optimizer_state_digest(post_optimizer_state)

    corpus_files = [
        {"path": str(Path(p)), "sha256": _sha256_file(Path(p))}
        for p in args.corpus
    ]
    runtime = _runtime_measurements()
    runtime["wallSeconds"] = result.wallSeconds
    train_state["corpusFiles"] = corpus_files
    train_state["runtime"] = runtime
    if args.resume_from:
        train_state["optimizerMode"] = "restored"
    elif getattr(args, "carry_optimizer", False):
        train_state["optimizerMode"] = "carried" if carry_optimizer_from else "reset-no-parent-state"
    else:
        train_state["optimizerMode"] = "fresh"
    if carry_optimizer_from:
        train_state["carryOptimizerFrom"] = carry_optimizer_from
        train_state["carryOptimizerState"] = "parent-optimizer-moments"
    if carry_rng_state is not None:
        train_state["carryRngState"] = "parent-rng-state"
    if legacy_reset_reason is not None:
        train_state["carryStateResetReason"] = legacy_reset_reason

    min_steps = int(getattr(args, "min_steps", 0) or 0)
    if min_steps > 0 and result.steps < min_steps:
        raise train_mod.TrainingStepsBelowMinimum(
            f"completed {result.steps} step(s), below the required minimum of {min_steps}; nothing published"
        )

    after_params = train_mod.named_parameter_snapshots(model)
    after_buffers = train_mod.named_buffer_snapshots(model)
    param_diff = train_mod.diff_tensors(before_params, after_params, tolerance=args.min_delta)
    buffer_diff = train_mod.assert_buffers_unchanged(before_buffers, after_buffers)
    _log(
        f"check 7: {param_diff['changedCount']}/{param_diff['compared']} parameters "
        f"changed; {len(buffer_diff['drifted'])} buffer(s) drifted"
    )

    # Identify the run by what it consumed, not by its version name: two runs can
    # both target v004 and differ in corpus, config or parent.
    run_id = hashlib.sha256(
        json.dumps(
            {
                "parent": parent,
                "config": train_state["config"],
                "packing": train_state["packing"],
            },
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()[:12]

    def _write_candidate(tmp: Path) -> None:
        """Populate a candidate directory with every artifact except the marker."""
        model.save_pretrained(tmp, safe_serialization=True)
        tokenizer.save_pretrained(tmp)
        # The readable state stays in the version: it is provenance, and the README
        # requires the config, dataset hash and RNG states on every checkpoint.
        store.write_json(tmp / "train-state.json", train_state)
        store.write_json(tmp / "parameter-diff.json", {"parameters": param_diff, "buffers": buffer_diff})
        store.write_json(
            tmp / "provenance.json",
            {
                "schema": "sma/provenance@1",
                "version": version,
                "configName": args.config,
                "parentVersion": parent,
                "trainingRunId": run_id,
                "nodeRunId": node_run_id,
                "initialisationType": "TRAINED",
                "pretrainedWeightsUsed": False,
                "parentInitialisationType": "RANDOM",
                "checkpointDtype": str(next(model.parameters()).dtype).replace("torch.", ""),
                "datasetHash": train_state["packing"]["datasetHash"],
                "tokenizerHash": train_state["packing"]["tokenizerHash"],
                "corpusFiles": corpus_files,
                "parentWeightFingerprint": _manifest_weight_fingerprint(
                    store.read_json(parent_dir / "init-manifest.json")
                ),
                "trainerCodeFingerprint": _python_code_fingerprint(),
                "trainingSeed": int(train_state["config"].get("seed", 0)),
                "validationSplit": {
                    "policy": train_state.get("corpusSplit", {}).get("validationPolicy"),
                    "splitHash": train_state.get("corpusSplit", {}).get("splitHash"),
                    "mode": train_state.get("corpusSplit", {}).get("mode"),
                },
                "runtime": runtime,
                "stepsCompleted": train_state.get("computedStepsCompleted", train_state["stepsCompleted"]),
                "checkpointStepsCompleted": train_state.get("checkpointStepsCompleted", train_state["stepsCompleted"]),
                "tokensSeen": train_state["tokensSeen"],
                "selectBest": bool(train_state.get("selectBest", False)),
                "selectedStep": train_state.get("selectedStep"),
                "selectedValidationLoss": train_state.get("selectedValidationLoss"),
                "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            },
        )
        manifest = store.read_json(parent_dir / "init-manifest.json")
        manifest = dict(manifest)
        manifest["version"] = version
        manifest["parentVersion"] = parent
        manifest["derivedFrom"] = parent
        manifest["initialisationType"] = "TRAINED"
        manifest["trainedSteps"] = train_state.get("computedStepsCompleted", train_state["stepsCompleted"])
        manifest["tensorHashesAfterTraining"] = proof.tensor_hashes(model)
        store.write_json(tmp / "init-manifest.json", manifest)

    stage_only = bool(getattr(args, "stage_only", False))
    if stage_only:
        # Commit-on-promotion: build the checkpoint durably but leave it
        # UNPUBLISHED. Node evaluates this directory, then either publishes it
        # (a real promotion) or discards it (a rejection). Neither the published
        # version list nor `active` ever sees a rejected candidate.
        #
        # The resume pickle rides along inside the staging dir (it describes the
        # run, not the version) and is moved to `_runs/` at publish time, so it
        # never becomes part of the immutable published record.
        with store.stage_dir(root, version) as tmp:
            _write_candidate(tmp)
            train_mod.save_train_state(tmp / f"{version}.train-state.pt", train_state, optimizer)
        _log(f"staged {version} (unpublished candidate; awaiting promotion)")
    else:
        # --- publish atomically; staging is discarded if anything below throws ---
        with store.staging_dir(root, version) as tmp:
            _write_candidate(tmp)
        store.commit_marker(
            root / version,
            {
                "parentVersion": parent,
                "stepsCompleted": train_state.get("computedStepsCompleted", train_state["stepsCompleted"]),
                "checkpointStepsCompleted": train_state.get("checkpointStepsCompleted", train_state["stepsCompleted"]),
                "finalTrainLoss": result.finalTrainLoss,
            },
        )
        # Optimizer moments live outside the version directory, deliberately. They
        # are ~8x the size of the fp32 weights for a 62M model, they are a torch
        # pickle rather than a reviewable record, and they describe a *run* that
        # may continue, not a version that is immutable once committed. Putting
        # them in the version would make every checkpoint 724 MiB instead of
        # 230 MiB and would mean checking a binary blob into git to satisfy
        # provenance that the JSON already carries.
        runs_dir = root / "_runs"
        runs_dir.mkdir(parents=True, exist_ok=True)
        resume_blob = runs_dir / f"{version}.train-state.pt"
        train_mod.save_train_state(resume_blob, train_state, optimizer)
        _log(f"committed {version} (resume state -> {resume_blob.name})")

    # A checkpoint exists only after the candidate artifacts were written. This
    # is the same boundary the lifecycle uses; it is an acknowledgement, not a
    # claim about training quality or promotion.
    emit_telemetry({
        "type": "checkpoint",
        "step": result.steps,
        "staged": stage_only,
        "version": version,
    })
    emit_telemetry({
        "type": "completed",
        "step": result.steps,
        "totalSteps": cfg.steps,
        "tokensSeen": result.tokensSeen,
        "finalTrainLoss": result.finalTrainLoss,
        "finalValidationLoss": result.finalValidationLoss,
        "elapsedMs": result.wallSeconds * 1000,
    })

    return {
        "ok": True,
        "verb": "train",
        "version": version,
        "parentVersion": parent,
        "trainingRunId": run_id,
        "nodeRunId": node_run_id,
        "published": not stage_only,
        "staged": stage_only,
        "carryOptimizerFrom": train_state.get("carryOptimizerFrom"),
        "optimizerMode": train_state.get("optimizerMode"),
        "carryStateResetReason": train_state.get("carryStateResetReason"),
        "carryRngState": rng_state_requested,
        "rngStatePresent": rng_state_present,
        "rngStateRestored": rng_state_restored,
        "rngStateUnconfirmed": False,
        "rngStateSourceVersion": parent if rng_state_requested else None,
        "rngStateSourceSha256": rng_state_source_sha,
        "localStepsCompleted": train_state.get("stepsCompleted"),
        "computedStepsCompleted": train_state.get("computedStepsCompleted", train_state.get("stepsCompleted")),
        "checkpointStepsCompleted": train_state.get("checkpointStepsCompleted", train_state.get("stepsCompleted")),
        **post_optimizer_summary,
        "adamwStepCounterBefore": parent_optimizer_summary["adamwStepCounter"] if parent_optimizer_summary else None,
        "adamwStepCounterValuesBefore": parent_optimizer_summary["adamwStepCounterValues"] if parent_optimizer_summary else [],
        "adamwStepCounterAfter": post_optimizer_summary["adamwStepCounter"],
        "adamwStepCounterValuesAfter": post_optimizer_summary["adamwStepCounterValues"],
        "optimizerStateSha256Before": parent_optimizer_sha,
        "optimizerStateSha256After": post_optimizer_sha,
        "device": device,
        "checkpointDtype": str(next(model.parameters()).dtype).replace("torch.", ""),
        "wallSeconds": result.wallSeconds,
        "runtime": runtime,
        "corpusFiles": corpus_files,
        "parentWeightFingerprint": _manifest_weight_fingerprint(
            store.read_json(parent_dir / "init-manifest.json")
        ),
        "trainerCodeFingerprint": _python_code_fingerprint(),
        "trainingSeed": int(train_state["config"].get("seed", 0)),
        "validationPolicy": train_state.get("corpusSplit", {}).get("validationPolicy"),
        "splitHash": train_state.get("corpusSplit", {}).get("splitHash"),
        "initialTrainLoss": result.initialTrainLoss,
        "finalTrainLoss": result.finalTrainLoss,
        "initialValidationLoss": result.initialValidationLoss,
        "finalValidationLoss": result.finalValidationLoss,
        "selectBest": bool(train_state.get("selectBest", False)),
        "selectedStep": result.selectedStep,
        "selectedValidationLoss": result.selectedValidationLoss,
        "stepsCompleted": train_state.get("computedStepsCompleted", train_state["stepsCompleted"]),
        "checkpointStepsCompleted": train_state.get("checkpointStepsCompleted", train_state["stepsCompleted"]),
        "tokensSeen": result.tokensSeen,
        "datasetHash": train_state["packing"]["datasetHash"],
        "documentBoundary": train_state["packing"].get("documentBoundary"),
        "eosTokenId": train_state["packing"].get("eosTokenId"),
        "blockCount": train_state["packing"]["blockCount"],
        "trainBlockCount": train_state["packing"].get("trainBlockCount"),
        "validationBlockCount": train_state["packing"].get("validationBlockCount"),
        "trainTokensSeen": train_state.get("corpusSplit", {}).get("trainTokensSeen"),
        "validationTokensSeen": train_state.get("corpusSplit", {}).get("validationTokensSeen"),
        "replayTokensSeen": train_state["packing"].get("roleTokenCounts", {}).get("replay", 0),
        "freshTokensSeen": train_state["packing"].get("roleTokenCounts", {}).get("train", 0),
        "replayDocumentCount": train_state["packing"].get("roleDocumentCounts", {}).get("replay", 0),
        "freshDocumentCount": train_state["packing"].get("roleDocumentCounts", {}).get("train", 0),
        "corpusSplit": train_state.get("corpusSplit"),
        "articleCount": len(train_state["packing"].get("articles", [])),
        "durationMs": int((time.perf_counter() - t0) * 1000),
        "checks": {
            "check5_ran": {"ok": True, "steps": train_state.get("computedStepsCompleted", train_state["stepsCompleted"])},
            "check7_parametersChanged": {
                "ok": param_diff["unchangedCount"] == 0 and not param_diff["onlyBefore"]
                and not param_diff["onlyAfter"]
                and not param_diff["shapeMismatch"],
                "compared": param_diff["compared"],
                "changed": param_diff["changedCount"],
                "unchanged": param_diff["unchangedCount"],
                "unchangedNames": [u["name"] for u in param_diff["unchanged"]],
                "minDelta": min((c["maxAbsDelta"] for c in param_diff["changed"]), default=0.0),
                "maxDelta": max((c["maxAbsDelta"] for c in param_diff["changed"]), default=0.0),
            },
            "check7_buffersUnchanged": {
                "ok": not buffer_diff["drifted"],
                "compared": buffer_diff["compared"],
                "drifted": buffer_diff["drifted"],
            },
        },
    }


def cmd_publish(args: argparse.Namespace) -> Dict[str, Any]:
    """Commit-on-promotion: promote a staged candidate into an immutable version.

    Idempotent. Publishing an already-committed version is a no-op, so a crash
    between building the checkpoint and promoting it can be retried safely — the
    recovery strategy is simply "publish again", never "guess what happened".
    """
    from . import store

    root = Path(args.out)
    version = args.version
    payload: Dict[str, Any] = {}
    staged = store.staging_version_path(root, version)
    manifest_path = staged / "init-manifest.json"
    if manifest_path.is_file():
        manifest = store.read_json(manifest_path)
        state = _safe_read_json(staged / "train-state.json")
        payload = {
            "parentVersion": manifest.get("parentVersion"),
            "stepsCompleted": manifest.get("trainedSteps") or state.get("stepsCompleted"),
        }
    result = store.publish_staged(root, version, payload or None)
    _log(f"publish {version}: committed={not result.get('alreadyCommitted')}")
    return {"ok": True, "verb": "publish", **result}


def cmd_discard(args: argparse.Namespace) -> Dict[str, Any]:
    """Commit-on-promotion: discard a staged candidate.

    A rejected candidate must never appear in the published lineage, but its
    provenance must survive: `--keep-record <dir>` copies the manifest, training
    state and diff out of the doomed checkpoint before the weights are removed.
    Idempotent: discarding an already-gone candidate is not an error.
    """
    from . import store

    root = Path(args.out)
    record_dir = Path(args.keep_record) if getattr(args, "keep_record", None) else None
    result = store.discard_staged(root, args.version, record_dir=record_dir)
    _log(f"discard {args.version}: removed={result.get('discarded')}")
    return {"ok": True, "verb": "discard", **result}


def cmd_prune(args: argparse.Namespace) -> Dict[str, Any]:
    """Retention: remove published versions outside the retained window.

    DRY RUN by default. This is the only operation in the store that deletes a
    published version, so it is explicit, reported and never triggered by
    training or promotion. The active version, the `--keep` most recent
    published versions and anything `--protect`ed are always retained.
    """
    from . import store

    root = Path(args.out)
    active = store.active_version(root)
    result = store.prune_versions(
        root,
        keep=args.keep,
        active=active,
        protect=args.protect or [],
        confirm=getattr(args, "confirm", False),
        allow_resume_loss=getattr(args, "allow_resume_loss", False),
    )
    if not result.get("executed"):
        _log(
            f"prune dry run: {result.get('pruneCount')} version(s) would be removed, "
            f"{result.get('freedBytes', 0) / 1e9:.2f} GB; {result.get('reason')}"
        )
    else:
        _log(
            f"prune executed: removed {result.get('removedCount')} version(s), "
            f"freed {result.get('freedBytes', 0) / 1e9:.2f} GB"
        )
    return {"ok": not result.get("refused"), "verb": "prune", **result}


def cmd_prune_runs(args: argparse.Namespace) -> Dict[str, Any]:
    """Retention for `_runs/` resume-state pickles.

    DRY RUN by default. This deletes ONLY the `<version>.train-state.pt`
    optimizer-moment blobs that are no longer needed to resume — never a
    published version, weight, or record file. The most recent `--keep`
    published versions, the active version, and anything `--protect`ed stay
    resumable.
    """
    from . import store

    root = Path(args.out)
    active = store.active_version(root)
    run_lock = getattr(args, "run_lock", None) or os.environ.get("SMA_RUN_LOCK")
    result = store.prune_runs(
        root,
        keep=args.keep,
        active=active,
        protect=args.protect or [],
        confirm=getattr(args, "confirm", False),
        external_run_lock=Path(run_lock) if run_lock else None,
    )
    if result.get("refused"):
        _log(f"prune-runs refused: {result.get('reason')}")
    elif not result.get("executed"):
        _log(
            f"prune-runs dry run: {result.get('pruneCount')} resume-state file(s) "
            f"would be removed, {result.get('plannedBytes', result.get('freedBytes', 0)) / 1e9:.2f} GB; "
            f"{result.get('reason')}"
        )
    else:
        _log(
            f"prune-runs executed: removed {result.get('removedCount')} file(s), "
            f"reclaimed {result.get('reclaimedBytes', result.get('freedBytes', 0)) / 1e9:.2f} GB"
        )
    return {"ok": not result.get("refused"), "verb": "prune-runs", **result}


def cmd_prune_log(args: argparse.Namespace) -> Dict[str, Any]:
    """The durable record of every pruning decision and its outcome."""
    from . import store

    root = Path(args.out)
    log = store.prune_log_path(root)
    records = []
    if log.is_file():
        for line in log.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line:
                try:
                    records.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    tombstones = store.pruned_versions(root)
    return {
        "ok": True,
        "verb": "prune-log",
        "entries": records,
        "entryCount": len(records),
        "prunedVersions": sorted(tombstones),
        "prunedCount": len(tombstones),
    }


def cmd_prune_status(args: argparse.Namespace) -> Dict[str, Any]:
    """Read-only operational report for disk/store retention.

    Reports filesystem capacity, the store's size and largest categories, the
    eligible and protected resume-state bytes, the last successful prune, the
    last error/skip, and whether the current policy is holding growth down. A
    threshold breach only raises a warning; it never deletes.
    """
    import shutil as _shutil

    from . import store

    root = Path(args.out)
    fs = _shutil.disk_usage(root if root.exists() else root.parent)
    used_pct = (fs.used / fs.total * 100.0) if fs.total else 0.0
    warn = float(getattr(args, "warn_pct", 80.0))
    crit = float(getattr(args, "crit_pct", 90.0))
    if used_pct >= crit:
        level = "critical"
    elif used_pct >= warn:
        level = "warning"
    else:
        level = "ok"

    active = store.active_version(root)
    try:
        plan = store.plan_prune_runs(root, keep=args.keep, active=active)
        eligible = plan["freedBytes"]
        protected = plan
    except (ValueError, OSError) as exc:
        plan = None
        eligible = 0
        protected = {"error": str(exc)}

    runs_dir = root / store.RUNS_DIR_NAME
    store_bytes = store._dir_bytes(root) if root.exists() else 0
    runs_bytes = store._dir_bytes(runs_dir) if runs_dir.is_dir() else 0

    log = store.runs_prune_log_path(root)
    last_success = None
    last_unconfirmed = None
    if log.is_file():
        for line in log.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except json.JSONDecodeError:
                continue
            schema = rec.get("schema")
            if schema == "sma/pruned-runs@1":
                # An outcome record proves the intent that preceded it completed.
                last_success = rec
                last_unconfirmed = None
            elif schema == "sma/prune-runs-intent@1":
                last_unconfirmed = rec

    return {
        "ok": True,
        "verb": "prune-status",
        "store": str(root),
        "filesystem": {
            "totalBytes": fs.total,
            "usedBytes": fs.used,
            "freeBytes": fs.free,
            "usedPercent": round(used_pct, 2),
        },
        "thresholds": {"warnPercent": warn, "critPercent": crit, "level": level},
        "storeBytes": store_bytes,
        "runsBytes": runs_bytes,
        "activeVersion": active,
        "eligibleBytes": eligible,
        "retainedCount": len(plan["retained"]) if plan else 0,
        "candidateCount": plan["pruneCount"] if plan else 0,
        "lastSuccessfulPrune": last_success,
        "lastPlannedButUnconfirmed": last_unconfirmed,
        "policy": {
            "keep": args.keep,
            "sufficient": (eligible == 0) or (store_bytes < fs.total * 0.5),
        },
    }


def _safe_read_json(path: Path) -> Dict[str, Any]:
    from . import store

    if Path(path).is_file():
        return store.read_json(path)
    return {}


def _load_dir_for_serving(version_dir: Path, device: str) -> tuple[Any, Any]:
    """Load weights + tokenizer from an already-resolved directory."""
    from transformers import AutoModelForCausalLM, AutoTokenizer

    tokenizer = AutoTokenizer.from_pretrained(version_dir)
    model = AutoModelForCausalLM.from_pretrained(version_dir, dtype="auto")
    model = model.to(device)
    return model, tokenizer


def _load_version_for_serving(
    root: Path, version: str, device: str
) -> tuple[Any, Any, Path]:
    """Load a committed version the one legal way: from its immutable directory.

    Chat, eval, generate and diff all resolve through `store.resolve_version_dir`,
    never through an export. The dtype is left at whatever the checkpoint stores
    so a hash check sees the real bytes; callers upcast to fp32 themselves when
    they want numerically comparable math across versions.
    """
    from . import store

    version_dir = store.resolve_version_dir(root, version)
    model, tokenizer = _load_dir_for_serving(version_dir, device)
    return model, tokenizer, version_dir


def _pack_paths(
    tokenizer: Any, paths: list, seq_len: int, tokenizer_path: Path
):
    from . import data as data_mod

    documents = data_mod.load_documents([Path(p) for p in paths])
    blocks, record = data_mod.pack(tokenizer, documents, seq_len, tokenizer_path)
    return blocks, record


def _load_documents_with_group(paths: list) -> list:
    """Load documents for per-document scoring, preserving a pairing/group key.

    A JSONL row's `sourceUrl`, `source` or `domain` becomes the cluster key; the
    articleId is the fallback. This is the grouping unit for the paired
    promotion bootstrap, so it is carried explicitly rather than inferred from
    the packed stream (which mixes documents across blocks).
    """
    import json

    docs = []
    for path in paths:
        p = Path(path)
        if not p.is_file():
            continue
        if p.suffix.lower() == ".jsonl":
            for index, line in enumerate(p.read_text(encoding="utf-8").splitlines()):
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except json.JSONDecodeError:
                    continue
                text = item.get("text") or item.get("completion") or ""
                if not str(text).strip():
                    continue
                group = item.get("sourceUrl") or item.get("source") or item.get("domain") or item.get("articleId") or f"{p.name}#{index}"
                docs.append({"articleId": item.get("articleId") or f"{p.name}#{index}", "text": str(text), "group": str(group)})
        else:
            text = p.read_text(encoding="utf-8")
            if text.strip():
                docs.append({"articleId": p.name, "text": text, "group": p.name})
    return docs


def _group_per_document(per_document: list) -> list:
    """Aggregate per-document losses into token-weighted source groups."""
    groups: Dict[str, Dict[str, Any]] = {}
    for row in per_document:
        key = str(row.get("group") or row.get("articleId") or "unknown")
        entry = groups.setdefault(key, {"group": key, "tokens": 0, "weighted": 0.0, "documents": 0})
        entry["tokens"] += int(row.get("tokens") or 0)
        entry["weighted"] += float(row.get("loss") or 0.0) * int(row.get("tokens") or 0)
        entry["documents"] += 1
    out = []
    for entry in groups.values():
        tokens = entry["tokens"]
        out.append(
            {
                "group": entry["group"],
                "tokens": tokens,
                "documents": entry["documents"],
                "loss": (entry["weighted"] / tokens) if tokens else None,
            }
        )
    return out


def _torch_dtype(name: Optional[str]):
    """Map a manifest dtype string to a torch dtype, or None if unknown."""
    import torch

    if not name:
        return None
    return {"bfloat16": torch.bfloat16, "float16": torch.float16, "float32": torch.float32}.get(
        name.removeprefix("torch.")
    )


def _verify_weights(model: Any, manifest: Dict[str, Any]) -> Dict[str, Any]:
    """Re-hash the loaded tensors and compare to the recorded manifest.

    This is what makes check 6 a statement about the bytes on disk rather than
    about the loader returning without raising: a fresh process must reproduce
    the exact digests the manifest committed.

    Only tensors that are actually *persisted* in the checkpoint can make that
    byte-level claim. The RoPE cache buffers are registered with
    ``persistent=False``, so every safetensors file omits them and the loader
    recomputes them from config (in fp32, whereas the init-time model held them
    in the build dtype, bf16). They cannot match a raw fp32 hash, but they are
    not unverifiable either: casting the reloaded buffer back to the *recorded*
    dtype must reproduce the manifest digest exactly. That reconciles the dtype
    difference and proves the buffer was reconstructed faithfully rather than
    merely present. Both facts are reported, and neither is counted as a
    persisted-tensor mismatch.
    """
    from . import proof, store

    recorded = store._tensor_hash_map(manifest)
    actual = proof.tensor_hashes(model)["tensors"]

    persisted = set(model.state_dict().keys())
    buffer_names = {name for name, _ in model.named_buffers()}
    derived_names = sorted(buffer_names - persisted)

    matched = 0
    mismatched: list = []
    missing: list = []
    derived: list = []
    for name, entry_rec in sorted(recorded.items()):
        digest = entry_rec["sha256"] if isinstance(entry_rec, dict) else entry_rec
        entry = actual.get(name)
        if name in derived_names:
            recorded_dtype = entry_rec.get("dtype") if isinstance(entry_rec, dict) else None
            loaded = None
            try:
                loaded = model.get_buffer(name)
            except AttributeError:
                loaded = None
            reconstructed = None
            if loaded is not None and isinstance(entry_rec, dict):
                torch_dtype = _torch_dtype(recorded_dtype)
                if torch_dtype is not None:
                    reconstructed = proof.tensor_sha256(loaded.to(torch_dtype)) == digest
            derived.append(
                {
                    "name": name,
                    "persistent": False,
                    "recordedSha256": digest,
                    "loadedSha256": entry["sha256"] if entry else None,
                    "recordedDtype": recorded_dtype,
                    "loadedDtype": entry["dtype"] if entry else None,
                    "reconstructed": reconstructed,
                    "reason": (
                        "non-persistent buffer: not stored in the checkpoint, recomputed "
                        "by the loader; reconciles to the manifest digest when cast to the "
                        "recorded dtype"
                    ),
                }
            )
            continue
        if entry is None:
            missing.append(name)
        elif entry["sha256"] == digest:
            matched += 1
        else:
            mismatched.append({"name": name, "recorded": digest, "actual": entry["sha256"]})

    unexpected = sorted(
        name
        for name in actual
        if name in persisted and name not in recorded
    )
    persisted_ok = not mismatched and not missing and not unexpected
    derived_ok = all(d.get("reconstructed") for d in derived)
    return {
        "verified": persisted_ok,
        "derivedReconstructed": derived_ok,
        "verifiedAll": persisted_ok and derived_ok,
        "recordedCount": len(recorded),
        "persistedCount": len(recorded) - len(derived),
        "actualCount": len(actual),
        "matched": matched,
        "mismatched": mismatched,
        "missing": missing,
        "unexpected": unexpected,
        "derivedTensors": derived,
    }


def cmd_eval(args: argparse.Namespace) -> Dict[str, Any]:
    """Check 8: a loss number. Check 6 (with --verify-weights): the bytes reload.

    The loss-signature band applies only to a freshly initialised, untrained
    checkpoint. A trained v002 legitimately scores far below ln(V); applying the
    band there would report a weight leak that did not happen.
    """
    from . import arch, proof, store, train as train_mod

    root = Path(args.out)
    device = _resolve_device(args.device)
    if getattr(args, "staged", False):
        # A staged candidate is a fully built checkpoint with no COMMITTED
        # marker: evaluate it in place so the promotion decision precedes
        # publication. A rejected candidate therefore never becomes a version.
        version_dir = store.staging_version_path(root, args.version)
        if not (version_dir / "init-manifest.json").is_file():
            raise FileNotFoundError(
                f"no staged candidate at {version_dir}; cannot evaluate {args.version}"
            )
        model, tokenizer = _load_dir_for_serving(version_dir, device)
    else:
        model, tokenizer, version_dir = _load_version_for_serving(root, args.version, device)
    model.eval()

    manifest = store.read_json(version_dir / "init-manifest.json")
    _total, _trainable, unique = arch.count_parameters(model)

    weights = {"parameterUniqueByStorage": unique}
    if args.verify_weights:
        weights.update(_verify_weights(model, manifest))
        if not weights["verified"]:
            raise AssertionError(
                f"{args.version} weights do not match its manifest: "
                f"{len(weights['mismatched'])} mismatch, {len(weights['missing'])} missing"
            )
        if not weights["derivedReconstructed"]:
            raise AssertionError(
                f"{args.version} non-persistent buffers did not reconcile to their "
                "manifest digests at the recorded dtype"
            )

    if args.eval_set:
        paths = [Path(args.eval_set)]
        source = "eval-set"
    else:
        paths = [Path(p) for p in (args.corpus or [])]
        source = "corpus"

    tokenizer_path = version_dir / "tokenizer.json"
    blocks, record = _pack_paths(tokenizer, paths, args.seq_len, tokenizer_path)
    model = model.float()
    loss = train_mod.mean_cross_entropy(
        model,
        blocks,
        device=device,
        micro_batch_size=args.micro_batch,
        compute_dtype="float32",
    )

    # Paired evidence for the promotion gate. The packed aggregate above cannot
    # define a standard error; the per-document (grouped) losses can. Computed
    # only on request so a diagnostic eval stays cheap.
    per_document = []
    group_losses = []
    if getattr(args, "per_document", False):
        per_document = train_mod.per_document_cross_entropy(
            model,
            _load_documents_with_group(paths),
            tokenizer,
            device=device,
            max_sequence_length=args.seq_len,
            compute_dtype="float32",
        )
        group_losses = _group_per_document(per_document)

    trained_steps = int(_safe_read_json(version_dir / "train-state.json").get("stepsCompleted") or 0)
    vocab = (manifest.get("architecture") or {}).get("vocabSize")
    if manifest.get("initialisationType") == "RANDOM" and trained_steps == 0:
        signature = {"applies": True, **proof.check_loss_signature(loss, int(vocab))}
    else:
        signature = {
            "applies": False,
            "loss": loss,
            "reason": (
                "the ln(V) band applies only to untrained RANDOM initialisations; a "
                "trained checkpoint is expected to score below it"
            ),
        }

    _log(
        f"eval {args.version}: loss {loss:.4f} over {record.blockCount} block(s) "
        f"from {record.documentCount} document(s)"
    )

    return {
        "ok": True,
        "verb": "eval",
        "version": args.version,
        "device": device,
        "source": source,
        "evalLoss": loss,
        "lossSignature": signature,
        "trainedSteps": trained_steps,
        "weights": weights,
        "evaluationSet": {
            "strategy": record.strategy,
            "datasetHash": record.datasetHash,
            "tokenizerHash": record.tokenizerHash,
            "sequenceLength": record.sequenceLength,
            "documentCount": record.documentCount,
            "blockCount": record.blockCount,
            "tokensSeen": record.tokensSeen,
            "articles": record.articles,
        },
        "perDocument": per_document,
        "groups": group_losses,
    }


def _generation_kwargs(
    *,
    max_new_tokens: int,
    temperature: float,
    top_p: float,
    seed: Optional[int],
    repetition_penalty: float,
    no_repeat_ngram_size: int,
) -> tuple[Dict[str, Any], str]:
    """Build the exact kwargs used by every generation path.

    Extracted so `generate_text` and the diagnostic path cannot drift. The
    diagnostic path adds only `output_scores`/`return_dict_in_generate`; it
    never changes these values or the model weights.
    """
    import torch

    gen_kwargs: Dict[str, Any] = {"max_new_tokens": int(max_new_tokens)}
    if repetition_penalty and float(repetition_penalty) > 1.0:
        gen_kwargs["repetition_penalty"] = float(repetition_penalty)
    if no_repeat_ngram_size and int(no_repeat_ngram_size) > 0:
        gen_kwargs["no_repeat_ngram_size"] = int(no_repeat_ngram_size)
    if temperature and temperature > 0:
        if seed is not None:
            torch.manual_seed(seed)
            if torch.cuda.is_available():
                torch.cuda.manual_seed_all(seed)
        gen_kwargs.update(do_sample=True, temperature=float(temperature), top_p=float(top_p))
        mode = "sample"
    else:
        gen_kwargs.update(do_sample=False)
        mode = "greedy"
    return gen_kwargs, mode


def generate_text(
    model: Any,
    tokenizer: Any,
    *,
    prompt: str,
    max_new_tokens: int = 32,
    temperature: float = 0.0,
    top_p: float = 0.95,
    seed: Optional[int] = 0,
    repetition_penalty: float = 1.0,
    no_repeat_ngram_size: int = 0,
    device: Optional[str] = None,
) -> Dict[str, Any]:
    """Run one generation pass and return the decoded result.

    Shared by the one-shot `generate` verb and the long-lived student worker so
    both decode identically. Sampling is greedy unless temperature > 0.
    """
    import torch

    gen_kwargs, mode = _generation_kwargs(
        max_new_tokens=max_new_tokens,
        temperature=temperature,
        top_p=top_p,
        seed=seed,
        repetition_penalty=repetition_penalty,
        no_repeat_ngram_size=no_repeat_ngram_size,
    )

    inputs = tokenizer(prompt, return_tensors="pt").to(model.device)
    prompt_tokens = int(inputs["input_ids"].shape[1])

    with torch.no_grad():
        output = model.generate(**inputs, **gen_kwargs)

    new_tokens = output[0][prompt_tokens:]
    text = tokenizer.decode(new_tokens, skip_special_tokens=True)
    return {
        "text": text,
        "mode": mode,
        "promptTokens": prompt_tokens,
        "generatedTokens": int(new_tokens.shape[0]),
        "repetitionPenalty": float(repetition_penalty) if repetition_penalty else 1.0,
        "noRepeatNgramSize": int(no_repeat_ngram_size) if no_repeat_ngram_size else 0,
    }


def score_continuation(
    model: Any,
    tokenizer: Any,
    *,
    prompt: str,
    continuation: str,
    device: Optional[str] = None,
) -> Dict[str, Any]:
    """Conditional mean loss of `continuation` given `prompt`.

    The prompt tokens are masked out of the loss, so this is a conditional
    likelihood over the continuation only. The mean (per continuation token) is
    returned alongside the sum so callers can choose explicit length
    normalisation; they must not compare raw sums across different lengths.
    """
    import torch

    boundary_prompt = prompt if prompt.endswith((" ", "\n", "\t")) else f"{prompt} "
    prompt_ids = tokenizer(boundary_prompt, add_special_tokens=False).input_ids
    continuation_ids = tokenizer(continuation, add_special_tokens=False).input_ids
    if not prompt_ids or not continuation_ids:
        raise ValueError("score_continuation requires non-empty prompt and continuation tokens")
    input_ids = torch.tensor([prompt_ids + continuation_ids], dtype=torch.long, device=model.device)
    labels = input_ids.clone()
    labels[:, : len(prompt_ids)] = -100
    model.eval()
    with torch.no_grad():
        out = model(input_ids=input_ids, labels=labels)
    loss = float(out.loss)
    tokens = len(continuation_ids)
    return {
        "loss": loss,
        "sumLoss": loss * tokens,
        "tokens": tokens,
        "promptTokens": len(prompt_ids),
        "continuationTokens": tokens,
    }


DEFAULT_DIAGNOSTIC_POSITIONS = (0, 1, 2, 4, 8, 16, 31)


def generate_text_with_diagnostics(
    model: Any,
    tokenizer: Any,
    *,
    prompt: str,
    max_new_tokens: int = 32,
    temperature: float = 0.0,
    top_p: float = 0.95,
    seed: Optional[int] = 0,
    repetition_penalty: float = 1.0,
    no_repeat_ngram_size: int = 0,
    selected_positions: Sequence[int] = DEFAULT_DIAGNOSTIC_POSITIONS,
) -> Dict[str, Any]:
    """Run the same generation as `generate_text`, plus diagnostics.

    The only addition to the inference call is `output_scores=True` and
    `return_dict_in_generate=True`; logits, temperature, sampling, weights and
    token ids are unchanged. The returned `generatedTokenIds` are the primary
    input to every repetition and EOS measurement.
    """
    import torch

    from . import generation_metrics as generation_metrics_mod

    gen_kwargs, mode = _generation_kwargs(
        max_new_tokens=max_new_tokens,
        temperature=temperature,
        top_p=top_p,
        seed=seed,
        repetition_penalty=repetition_penalty,
        no_repeat_ngram_size=no_repeat_ngram_size,
    )
    inputs = tokenizer(prompt, return_tensors="pt").to(model.device)
    prompt_tokens = int(inputs["input_ids"].shape[1])
    with torch.no_grad():
        output = model.generate(
            **inputs,
            **gen_kwargs,
            output_scores=True,
            return_dict_in_generate=True,
        )
    new_tokens = output.sequences[0][prompt_tokens:]
    ids = [int(value) for value in new_tokens.tolist()]
    text = tokenizer.decode(new_tokens, skip_special_tokens=True)
    eos_token_id = getattr(model.config, "eos_token_id", None)

    steps: List[Dict[str, Any]] = []
    for position, score in enumerate(output.scores):
        logits = score[0] if getattr(score, "ndim", 1) > 1 else score
        target = ids[position] if position < len(ids) else None
        stats = generation_metrics_mod.distribution_stats(
            logits,
            tokenizer=tokenizer,
            eos_token_id=eos_token_id,
            target_token_id=target,
        )
        step: Dict[str, Any] = {
            "position": position,
            "tokenId": target,
            "tokenText": tokenizer.decode([target]) if target is not None else None,
        }
        if stats is None:
            step.update(
                {
                    "entropyNats": None,
                    "top1Prob": None,
                    "top5ProbMass": None,
                    "top10ProbMass": None,
                    "concentration": None,
                    "eosProb": None,
                    "eosRank": None,
                    "targetProb": None,
                    "targetRank": None,
                    "topTokenIds": [],
                }
            )
        else:
            step.update(stats)
        steps.append(step)

    if ids:
        selected = sorted(
            {max(0, min(int(position), len(ids) - 1)) for position in selected_positions}
        )
    else:
        selected = []
    selected_set = set(selected)
    for step in steps:
        if step["position"] not in selected_set:
            step.pop("topTokens", None)

    repetition = generation_metrics_mod.repetition_metrics(ids, tokenizer=tokenizer)
    return {
        "prompt": prompt,
        "promptTokenIds": inputs["input_ids"][0].tolist(),
        "promptTokens": prompt_tokens,
        "generatedTokenIds": ids,
        "generatedTokens": len(ids),
        "text": text,
        "mode": mode,
        "selectedPositions": selected,
        "steps": steps,
        "distributionSummary": generation_metrics_mod.summarize_steps(steps),
        "repetition": repetition,
        "eos": generation_metrics_mod.eos_diagnostics(
            steps,
            ids,
            eos_token_id=eos_token_id,
            max_new_tokens=max_new_tokens,
        ),
    }


def _checkpoint_identity(version_dir: Path) -> Dict[str, Any]:
    from . import store

    files: Dict[str, Any] = {}
    for name in (
        "config.json",
        "generation_config.json",
        "tokenizer.json",
        "tokenizer_config.json",
        "init-manifest.json",
    ):
        path = version_dir / name
        if path.is_file():
            files[name] = {"sha256": _sha256_file(path), "bytes": path.stat().st_size}
    weights = []
    for path in store.weight_files(version_dir):
        weights.append(
            {"name": path.name, "sha256": _sha256_file(path), "bytes": path.stat().st_size}
        )
    model_sha = weights[0]["sha256"] if len(weights) == 1 else None
    return {"files": files, "weights": weights, "modelSha256": model_sha}


def cmd_generate_diagnostics(args: argparse.Namespace) -> Dict[str, Any]:
    """Measure generation without changing the production generation path.

    This is the new diagnostic verb. The legacy ``generate-quality`` verb is
    intentionally unchanged, so existing ledger entries keep their meaning.
    """
    from . import generation_metrics as generation_metrics_mod
    from . import generation_prompts as generation_prompts_mod
    from . import store

    root = Path(args.out)
    device = _resolve_device(args.device)
    model, tokenizer, version_dir = _load_version_for_serving(root, args.version, device)
    model.eval()

    manifest = store.read_json(version_dir / "init-manifest.json")
    try:
        artifact = store.artifact_name(manifest)
    except ValueError:
        artifact = None

    suite = generation_prompts_mod.get_prompt_suite(args.prompt_suite)
    thresholds = generation_metrics_mod.resolve_thresholds(
        {
            "uniqueTokenRatioFloor": args.unique_token_floor,
            "uniqueBigramRatioFloor": args.unique_bigram_floor,
            "repeatedBigramFractionCeiling": args.repeated_bigram_ceiling,
            "maxRunCeiling": args.max_run_ceiling,
            "cycleMinRepetitions": args.cycle_min_repetitions,
            "cycleMinPeriod": args.cycle_min_period,
            "cycleMaxPeriod": args.cycle_max_period,
            "cycleCoverageFloor": args.cycle_coverage_floor,
        }
    )
    positions = tuple(args.positions) if args.positions else DEFAULT_DIAGNOSTIC_POSITIONS

    samples: List[Dict[str, Any]] = []
    for prompt in suite["prompts"]:
        result = generate_text_with_diagnostics(
            model,
            tokenizer,
            prompt=prompt["text"],
            max_new_tokens=int(args.max_new_tokens),
            temperature=0.0,
            top_p=0.95,
            seed=0,
            repetition_penalty=1.0,
            no_repeat_ngram_size=0,
            selected_positions=positions,
        )
        classification = generation_metrics_mod.classify_repetition(
            result["repetition"],
            thresholds=thresholds,
            applied=bool(args.classify),
        )
        samples.append(
            {
                "promptId": prompt["id"],
                "category": prompt["category"],
                "prompt": prompt["text"],
                "promptHash": generation_metrics_mod.prompt_text_hash(prompt["text"]),
                **result,
                "classification": classification,
            }
        )

    aggregate = generation_metrics_mod.aggregate_samples(samples)
    flagged = [
        sample["promptId"]
        for sample in samples
        if sample["classification"].get("degenerate")
    ]
    aggregate["classification"] = {
        "applied": bool(args.classify),
        "thresholds": thresholds,
        "flaggedSampleIds": flagged,
        "flaggedSampleCount": len(flagged),
    }
    aggregate["eosTokenId"] = getattr(model.config, "eos_token_id", None)

    embedding = model.get_input_embeddings().weight
    total_parameters = int(sum(parameter.numel() for parameter in model.parameters()))
    embedding_parameters = int(embedding.numel())
    checkpoint = _checkpoint_identity(version_dir)
    tokenizer_file = version_dir / "tokenizer.json"

    import platform as platform_mod

    import torch as torch_mod
    import transformers as transformers_mod
    import tokenizers as tokenizers_mod

    runtime = {
        "python": platform_mod.python_version(),
        "torch": torch_mod.__version__,
        "transformers": transformers_mod.__version__,
        "tokenizers": tokenizers_mod.__version__,
        "device": device,
        "deviceName": (
            torch_mod.cuda.get_device_name(0)
            if device == "cuda" and torch_mod.cuda.is_available()
            else platform_mod.processor()
        ),
    }

    _log(
        f"generate-diagnostics {args.version}: {len(samples)} prompt(s), "
        f"suite {suite['version']} ({suite['hash'][:12]}), {device}"
    )
    return {
        "ok": True,
        "verb": "generate-diagnostics",
        "version": args.version,
        "artifactName": artifact,
        "modelFingerprint": artifact,
        "device": device,
        "runtime": runtime,
        "modelSha256": checkpoint["modelSha256"],
        "checkpoint": checkpoint,
        "modelConfig": {
            "modelClass": type(model).__name__,
            "modelType": getattr(model.config, "model_type", None),
            "architectures": list(getattr(model.config, "architectures", []) or []),
            "vocabSize": int(model.config.vocab_size),
            "hiddenSize": int(model.config.hidden_size),
            "numHiddenLayers": int(model.config.num_hidden_layers),
            "numAttentionHeads": int(model.config.num_attention_heads),
            "numKeyValueHeads": int(model.config.num_key_value_heads),
            "maxPositionEmbeddings": int(model.config.max_position_embeddings),
            "tieWordEmbeddings": bool(model.config.tie_word_embeddings),
            "bosTokenId": model.config.bos_token_id,
            "eosTokenId": model.config.eos_token_id,
            "padTokenId": model.config.pad_token_id,
            "dtype": str(next(model.parameters()).dtype).replace("torch.", ""),
            "parametersTotal": total_parameters,
            "embeddingParameters": embedding_parameters,
            "nonEmbeddingParameters": total_parameters - embedding_parameters,
        },
        "tokenizer": {
            "class": tokenizer.__class__.__name__,
            "sha256": _sha256_file(tokenizer_file),
            "vocabSize": int(tokenizer.vocab_size),
            "len": len(tokenizer),
            "bosTokenId": tokenizer.bos_token_id,
            "eosTokenId": tokenizer.eos_token_id,
            "padTokenId": tokenizer.pad_token_id,
            "unkTokenId": tokenizer.unk_token_id,
            "modelMaxLength": tokenizer.model_max_length,
            "addedTokenCount": len(tokenizer.added_tokens_decoder),
        },
        "generationImplementation": {
            "version": "generate-diagnostics-v1",
            "metricsVersion": generation_metrics_mod.METRICS_VERSION,
            "pythonCodeFingerprint": _python_code_fingerprint(),
        },
        "promptSuite": {
            "version": suite["version"],
            "hash": suite["hash"],
            "promptCount": suite["promptCount"],
            "prompts": suite["prompts"],
        },
        "decoding": {
            "mode": samples[0]["mode"] if samples else "greedy",
            "doSample": False,
            "temperature": 0.0,
            "topP": 0.95,
            "seed": 0,
            "maxNewTokens": int(args.max_new_tokens),
            "repetitionPenalty": 1.0,
            "noRepeatNgramSize": 0,
            "useCache": bool(getattr(model.config, "use_cache", True)),
            "primaryBaseline": True,
        },
        "promptCount": len(samples),
        "aggregate": aggregate,
        "samples": samples,
        "limitations": [
            "A fixed prompt suite is a diagnostic, not a claim of general language capability.",
            "Greedy decoding is the primary baseline; sampling comparisons, if added, are supplementary.",
            "Repetition metrics are token-id based. Decoded text is retained for human inspection only.",
            "Advisory classification is disabled unless --classify is passed; raw measurements are always reported.",
            "Thresholds are heuristic defaults and do not replace human review or a pre-registered acceptance rule.",
            "The model has no trained EOS; EOS measurements describe that limitation, not a stopping policy.",
        ],
    }


def cmd_generate(args: argparse.Namespace) -> Dict[str, Any]:
    """Check 11: generation runs from a committed checkpoint.

    Nonsense output is expected and acceptable at 62M with a few thousand tokens
    of training; the point is that the plumbing loads the immutable directory and
    decodes. The prompt is echoed so a caller can tell it is the same request.
    """
    from . import store

    root = Path(args.out)
    device = _resolve_device(args.device)
    model, tokenizer, version_dir = _load_version_for_serving(root, args.version, device)
    model.eval()

    result = generate_text(
        model,
        tokenizer,
        prompt=args.prompt,
        max_new_tokens=args.max_new_tokens,
        temperature=args.temperature,
        top_p=args.top_p,
        seed=args.seed,
        repetition_penalty=getattr(args, "repetition_penalty", 1.0),
        no_repeat_ngram_size=getattr(args, "no_repeat_ngram_size", 0),
        device=device,
    )

    manifest = store.read_json(version_dir / "init-manifest.json")
    try:
        artifact = store.artifact_name(manifest)
    except ValueError:
        artifact = None

    _log(f"generate {args.version}: {result['generatedTokens']} new token(s) ({result['mode']})")

    return {
        "ok": True,
        "verb": "generate",
        "version": args.version,
        "artifactName": artifact,
        "device": device,
        "dtype": str(next(model.parameters()).dtype).replace("torch.", ""),
        "mode": result["mode"],
        "prompt": args.prompt,
        "text": result["text"],
        "promptTokens": result["promptTokens"],
        "generatedTokens": result["generatedTokens"],
        "repetitionPenalty": result["repetitionPenalty"],
        "noRepeatNgramSize": result["noRepeatNgramSize"],
    }


# A small, fixed set of held-out prompts for generation quality. Deliberately
# disjoint from the frozen evaluation set, so scoring generation quality never
# trains against (or leaks) promotion evidence.
QUALITY_PROMPTS = [
    "The capital of France is",
    "Water boils at a temperature of",
    "The first law of thermodynamics states that",
    "A steam engine converts heat into",
    "Photosynthesis uses light to produce",
]


def repetition_metrics(tokenizer: Any, text: str) -> Dict[str, Any]:
    """Deterministic repetition indicators over tokenizer token ids.

    Degenerate generation ("The 6 is a 6" and worse) is characterised by a low
    unique-token ratio, a low unique-bigram ratio and a long run of a single
    repeated token. These three numbers make that measurable and comparable
    across the lineage without any sampling or model judgement.
    """
    ids = tokenizer(str(text or ""), add_special_tokens=False).input_ids
    n = len(ids)
    if n == 0:
        return {"tokens": 0, "unique1": 0, "unique2": 0, "rep1": None, "rep2": None, "maxRun": 0}
    unique1 = len(set(ids))
    bigrams = [(ids[i], ids[i + 1]) for i in range(n - 1)]
    unique2 = len(set(bigrams))
    max_run = 1
    run = 1
    for i in range(1, n):
        if ids[i] == ids[i - 1]:
            run += 1
            max_run = max(max_run, run)
        else:
            run = 1
    return {
        "tokens": n,
        "unique1": unique1,
        "unique2": unique2,
        "rep1": unique1 / n,
        "rep2": unique2 / (n - 1) if n > 1 else None,
        "maxRun": max_run,
    }


def cmd_generate_quality(args: argparse.Namespace) -> Dict[str, Any]:
    """Generation-quality report: a regression check, never a promotion gate.

    Loads a committed version and greedily decodes the fixed held-out prompts,
    then reports deterministic repetition indicators so a lineage that drifts
    into degenerate output ("The 6 is a 6") is visible in the ledger rather than
    discovered in chat.
    """
    from . import store

    root = Path(args.out)
    device = _resolve_device(args.device)
    model, tokenizer, version_dir = _load_version_for_serving(root, args.version, device)
    model.eval()

    samples = []
    for promptIndex, prompt in enumerate(QUALITY_PROMPTS):
        result = generate_text(
            model,
            tokenizer,
            prompt=prompt,
            max_new_tokens=int(args.max_new_tokens),
            temperature=0.0,
            top_p=0.95,
            seed=0,
            repetition_penalty=getattr(args, "repetition_penalty", 1.0),
            no_repeat_ngram_size=getattr(args, "no_repeat_ngram_size", 0),
            device=device,
        )
        metrics = repetition_metrics(tokenizer, result["text"])
        samples.append({
            "promptId": f"quality-v1-{promptIndex + 1:02d}",
            "prompt": prompt,
            "text": result["text"],
            "maxNewTokens": int(args.max_new_tokens),
            "temperature": 0.0,
            "topP": 0.95,
            "seed": 0,
            "generatedTokens": result.get("generatedTokens"),
            "repetitionPenalty": result["repetitionPenalty"],
            "noRepeatNgramSize": result["noRepeatNgramSize"],
            **metrics,
        })

    n = len(samples) or 1
    mean = lambda key: sum(s[key] for s in samples if s[key] is not None) / max(1, sum(1 for s in samples if s[key] is not None)) if any(s[key] is not None for s in samples) else None

    manifest = store.read_json(version_dir / "init-manifest.json")
    try:
        artifact = store.artifact_name(manifest)
    except ValueError:
        artifact = None

    return {
        "ok": True,
        "verb": "generate-quality",
        "version": args.version,
        "artifactName": artifact,
        "modelFingerprint": artifact,
        "promptBankVersion": "quality-prompts-v1",
        "promptIds": [sample["promptId"] for sample in samples],
        "decoding": {
            "temperature": 0.0,
            "topP": 0.95,
            "seed": 0,
            "maxNewTokens": int(args.max_new_tokens),
            "repetitionPenalty": getattr(args, "repetition_penalty", 1.0),
            "noRepeatNgramSize": getattr(args, "no_repeat_ngram_size", 0),
        },
        "device": device,
        "promptCount": len(samples),
        "aggregate": {
            "totalTokens": sum(s["tokens"] for s in samples),
            "meanRep1": mean("rep1"),
            "meanRep2": mean("rep2"),
            "maxRun": max((s["maxRun"] for s in samples), default=0),
            "meanLength": sum(s["tokens"] for s in samples) / n,
        },
        "samples": samples,
    }


def cmd_diff(args: argparse.Namespace) -> Dict[str, Any]:
    """Check 10: versions are comparable and the diff is explainable.

    Compared by tensor name and by fp32 value, never by digest sets: the model
    records 76 entries that yield only 59 distinct digests (17 RMSNorm weights
    are 1.0, the RoPE buffers are a closed form), so a digest-set comparison
    cannot say which tensor moved. Values are cast to fp32 first so a bf16 v001
    and an fp32 v002 are compared on what they mean, not on how they were stored.
    """
    from . import store, train as train_mod

    root = Path(args.out)
    device = _resolve_device(args.device)
    a_dir = store.resolve_version_dir(root, args.a)
    b_dir = store.resolve_version_dir(root, args.b)

    model_a, tok_a, _ = _load_version_for_serving(root, args.a, device)
    model_b, tok_b, _ = _load_version_for_serving(root, args.b, device)
    model_a, model_b = model_a.float().eval(), model_b.float().eval()

    param_diff = train_mod.diff_tensors(
        train_mod.named_parameter_snapshots(model_a),
        train_mod.named_parameter_snapshots(model_b),
        tolerance=args.tolerance,
    )
    buffer_diff = train_mod.assert_buffers_unchanged(
        train_mod.named_buffer_snapshots(model_a),
        train_mod.named_buffer_snapshots(model_b),
    )

    man_a = store.read_json(a_dir / "init-manifest.json")
    man_b = store.read_json(b_dir / "init-manifest.json")
    prov_a = _safe_read_json(a_dir / "provenance.json")
    prov_b = _safe_read_json(b_dir / "provenance.json")
    arch_a, arch_b = man_a.get("architecture") or {}, man_b.get("architecture") or {}

    parity_fields = (
        "numHiddenLayers",
        "hiddenSize",
        "numAttentionHeads",
        "numKeyValueHeads",
        "headDim",
        "intermediateSize",
        "vocabSize",
        "ropeTheta",
        "noRopeLayerInterval",
        "tieWordEmbeddings",
    )
    architecture_parity = {
        field: {"a": arch_a.get(field), "b": arch_b.get(field), "equal": arch_a.get(field) == arch_b.get(field)}
        for field in parity_fields
    }

    names_match = (
        not param_diff["onlyBefore"]
        and not param_diff["onlyAfter"]
        and not param_diff["shapeMismatch"]
    )

    losses = None
    if args.eval_set or args.corpus:
        paths = [Path(args.eval_set)] if args.eval_set else [Path(p) for p in args.corpus]
        blocks_a, record = _pack_paths(tok_a, paths, args.seq_len, a_dir / "tokenizer.json")
        loss_a = train_mod.mean_cross_entropy(
            model_a, blocks_a, device=device, micro_batch_size=args.micro_batch, compute_dtype="float32"
        )
        blocks_b, _ = _pack_paths(tok_b, paths, args.seq_len, b_dir / "tokenizer.json")
        loss_b = train_mod.mean_cross_entropy(
            model_b, blocks_b, device=device, micro_batch_size=args.micro_batch, compute_dtype="float32"
        )
        losses = {
            "datasetHash": record.datasetHash,
            "a": loss_a,
            "b": loss_b,
            "delta": (loss_b - loss_a) if (loss_a is not None and loss_b is not None) else None,
            "decreased": (
                loss_b < loss_a if (loss_a is not None and loss_b is not None) else None
            ),
        }

    _log(
        f"diff {args.a} -> {args.b}: {param_diff['changedCount']}/{param_diff['compared']} "
        f"parameters differ, {len(buffer_diff['drifted'])} buffer(s) drifted"
    )

    return {
        "ok": True,
        "verb": "diff",
        "a": args.a,
        "b": args.b,
        "device": device,
        "parentChain": {
            "a": prov_a.get("parentVersion"),
            "b": prov_b.get("parentVersion"),
            "aInitialisationType": man_a.get("initialisationType"),
            "bInitialisationType": man_b.get("initialisationType"),
        },
        "architectureParity": architecture_parity,
        "sameArchitecture": names_match and all(v["equal"] for v in architecture_parity.values()),
        "parameters": param_diff,
        "buffers": buffer_diff,
        "losses": losses,
        "explainableDiff": {
            "parameterNamesMatch": names_match,
            "compared": param_diff["compared"],
            "changedCount": param_diff["changedCount"],
            "unchangedCount": param_diff["unchangedCount"],
            "changedNames": [c["name"] for c in param_diff["changed"]],
            "unchangedNames": [u["name"] for u in param_diff["unchanged"]],
            "buffersUnchanged": not buffer_diff["drifted"],
            "lossDecreased": losses["decreased"] if losses else None,
        },
    }


# --------------------------------------------------------------- corpus-info


def cmd_corpus_info(args: argparse.Namespace) -> Dict[str, Any]:
    """Preflight: can this corpus form at least one block at `--seq-len`?

    Loads only the parent's tokenizer (never the model) and packs the corpus, so
    the training lifecycle can refuse — or, in continuous mode, wait for more
    material — *before* it spends a TrainingRun. The same `pack` routine backs
    training, so the answer cannot drift from what training would do.
    """
    from transformers import AutoTokenizer

    from . import data as data_mod, store

    root = Path(args.out)
    parent = args.parent
    parent_dir = store.version_path(root, parent)
    if not store.is_committed(parent_dir):
        raise FileNotFoundError(
            f"parent {parent} is not committed ({parent_dir}); refusing to size a corpus against it"
        )
    if getattr(args, "require_prospective_validation", False) and getattr(
        args, "validation_policy", "document-source-disjoint"
    ) != "document-source-disjoint":
        raise ValueError(
            "--require-prospective-validation requires "
            "--validation-policy document-source-disjoint"
        )
    tokenizer_file = parent_dir / "tokenizer.json"
    if not tokenizer_file.is_file():
        raise FileNotFoundError(f"parent has no tokenizer.json: {tokenizer_file}")

    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"

    tokenizer = AutoTokenizer.from_pretrained(parent_dir)
    documents = data_mod.load_documents([Path(p) for p in args.corpus])
    try:
        train_blocks, val_blocks, record, split = data_mod.pack_for_training(
            tokenizer,
            documents,
            args.seq_len,
            tokenizer_file,
            int(getattr(args, "val_blocks", 0) or 0),
            on_warning=_log,
            document_boundary=getattr(args, "document_boundary", "separator"),
            validation_policy=getattr(args, "validation_policy", "document-source-disjoint"),
        )
    except data_mod.InsufficientValidationError as exc:
        _log(f"INSUFFICIENT VALIDATION: {exc}")
        return {
            "ok": False,
            "verb": "corpus-info",
            "code": "INSUFFICIENT_VALIDATION",
            "error": str(exc),
            "parentVersion": parent,
            "documentCount": len(documents),
            "blockCount": 0,
            "trainBlockCount": 0,
            "trainTokensSeen": 0,
        }
    except data_mod.InsufficientCorpusError as exc:
        _log(f"INSUFFICIENT CORPUS: {exc}")
        return {
            "ok": False,
            "verb": "corpus-info",
            "code": "INSUFFICIENT_CORPUS",
            "error": str(exc),
            "parentVersion": parent,
            "documentCount": len(documents),
            "blockCount": 0,
            "trainBlockCount": 0,
            "trainTokensSeen": 0,
        }
    return {
        "ok": True,
        "verb": "corpus-info",
        "parentVersion": parent,
        "documentCount": record.documentCount,
        # `blockCount` is the packed total (train + used validation); the budget
        # is computed from `trainBlockCount`, because that is what the optimizer
        # actually samples.
        "blockCount": record.blockCount,
        "trainBlockCount": int(train_blocks.shape[0]),
        "validationBlockCount": int(val_blocks.shape[0]),
        "documentBoundary": record.documentBoundary,
        "eosTokenId": record.eosTokenId,
        "tokensSeen": record.tokensSeen,
        "trainTokensSeen": split["trainTokensSeen"],
        "validationTokensSeen": split["validationTokensSeen"],
        "replayTokensSeen": record.roleTokenCounts.get("replay", 0),
        "replayDocumentCount": record.roleDocumentCounts.get("replay", 0),
        "freshTokensSeen": record.roleTokenCounts.get("train", 0),
        "freshDocumentCount": record.roleDocumentCounts.get("train", 0),
        "validationShortfall": split["shortfall"],
        "corpusSplitMode": split["mode"],
        "datasetHash": record.datasetHash,
    }


# --------------------------------------------------------------------- main


def build_parser() -> argparse.ArgumentParser:
    from . import configs

    p = argparse.ArgumentParser(prog="python -m sma.brain", description=__doc__)
    p.add_argument("--out", default=str(store_root()), help="brain version root")
    sub = p.add_subparsers(dest="verb", required=True)

    def common(sp):
        sp.add_argument("--out", default=str(store_root()))

    sp = sub.add_parser("init", help="randomly initialise a new brain version")
    sp.add_argument("--config", default="small", choices=list(configs.CONFIG_NAMES))
    sp.add_argument("--seed", type=int, default=0)
    sp.add_argument("--repo", default=configs.ARCH_REFERENCE_REPO)
    sp.add_argument("--version", default=None, help="explicit version name; default is next free vNNN")
    sp.add_argument("--out", default=str(store_root()))
    sp.set_defaults(func=cmd_init)

    sp = sub.add_parser("status", help="list brain versions")
    sp.add_argument("--out", default=str(store_root()))
    sp.set_defaults(func=cmd_status)

    sp = sub.add_parser("train", help="train a child version from a parent")
    sp.add_argument("--parent", required=True, help="committed parent version, e.g. v001")
    sp.add_argument("--corpus", required=True, nargs="+", help="fixture .txt or .jsonl")
    sp.add_argument("--config", default="small", choices=list(configs.CONFIG_NAMES))
    sp.add_argument("--version", default=None, help="default is next free vNNN")
    sp.add_argument("--out", default=str(store_root()))
    sp.add_argument(
        "--run-id",
        dest="run_id",
        default=None,
        help="Node TrainingRun id; persisted into provenance before commit so the "
        "committed checkpoint is linked to the run that produced it",
    )
    sp.add_argument(
        "--lr",
        type=float,
        required=True,
        help="learning rate. Required, with no default, on purpose: see the README "
        "section on loss instability before picking a value.",
    )
    sp.add_argument("--steps", type=int, default=60)
    sp.add_argument(
        "--min-steps",
        dest="min_steps",
        type=int,
        default=0,
        help="refuse to publish a run that completed fewer than this many optimizer steps (0 disables)",
    )
    sp.add_argument("--seq-len", type=int, default=128)
    sp.add_argument(
        "--document-boundary",
        dest="document_boundary",
        choices=["separator", "eos"],
        default="separator",
        help="separator keeps concatenate-chunk-v1; eos inserts the tokenizer EOS after every document",
    )
    sp.add_argument("--micro-batch", type=int, default=2)
    sp.add_argument("--grad-accum", type=int, default=2)
    sp.add_argument("--warmup", type=int, default=10)
    sp.add_argument("--val-blocks", type=int, default=2)
    sp.add_argument(
        "--validation-policy",
        choices=["document-source-disjoint", "legacy-tail-split"],
        default="document-source-disjoint",
        help="document-source-disjoint fails closed when no validation rows can be packed",
    )
    sp.add_argument(
        "--allow-legacy-validation",
        action="store_true",
        help="explicit opt-in for isolated fixtures using legacy tail splitting",
    )
    sp.add_argument(
        "--require-prospective-validation",
        action="store_true",
        help="assert validation came from a prospective Node partition",
    )
    sp.add_argument("--grad-clip", type=float, default=1.0, help="0 disables clipping")
    sp.add_argument("--spike-factor", type=float, default=2.5, help="0 disables spike detection")
    sp.add_argument(
        "--spike-consecutive",
        type=int,
        default=3,
        help="consecutive steps above mean+factor*sd before a spike is fatal; "
        "an isolated spike is logged but tolerated",
    )
    sp.add_argument("--min-delta", type=float, default=1e-7, help="check 7 materiality floor")
    sp.add_argument("--seed", type=int, default=0)
    sp.add_argument("--device", default="auto", help="auto | cpu | cuda")
    sp.add_argument("--compute-dtype", default="bfloat16", choices=["bfloat16", "float32"])
    sp.add_argument("--log-every", type=int, default=1)
    sp.add_argument(
        "--eval-every",
        type=int,
        default=int(os.environ.get("TRAIN_EVAL_EVERY", "0")),
        help="record held-out validation loss every N steps (0 = only opening and closing)",
    )
    sp.add_argument(
        "--resume-from",
        default=None,
        help="version whose train state to continue from; pair with a larger --steps",
    )
    sp.add_argument(
        "--select-best",
        dest="select_best",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="publish the best held-out-validation checkpoint instead of the final step",
    )
    sp.add_argument(
        "--stage-only",
        dest="stage_only",
        action="store_true",
        help="build the candidate durably but DO NOT publish it; promote with `publish` "
        "or remove with `discard` (commit-on-promotion)",
    )
    sp.add_argument(
        "--carry-optimizer",
        dest="carry_optimizer",
        action="store_true",
        help="carry AdamW moments from the parent's _runs/<parent>.train-state.pt "
        "when continuing a working checkpoint across a different corpus",
    )
    sp.add_argument(
        "--require-parent-optimizer",
        dest="require_parent_optimizer",
        action="store_true",
        help="fail closed if the selected parent has no usable optimizer state; "
        "intended for explicit stable-parent continuation",
    )
    sp.add_argument(
        "--carry-rng-state",
        dest="carry_rng_state",
        action="store_true",
        help="also restore the parent's recorded RNG state when carrying optimizer moments",
    )
    sp.set_defaults(func=cmd_train)

    sp = sub.add_parser(
        "init-state",
        help="create a new zero-step optimizer/RNG state from a committed parent (read-only parent)",
    )
    sp.add_argument("--parent", required=True, help="immutable parent version, e.g. v939")
    sp.add_argument("--out", default=str(store_root()))
    sp.add_argument("--output", default=None, help="new .train-state.pt path; default _runs/<parent>.fresh.train-state.pt")
    sp.add_argument("--lr", type=float, required=True)
    sp.add_argument("--weight-decay", type=float, default=0.01)
    sp.add_argument("--betas", type=lambda v: [float(x) for x in v.split(",")], default=[0.9, 0.95])
    sp.add_argument("--eps", type=float, default=1e-8)
    sp.add_argument("--seed", type=int, default=0)
    sp.add_argument("--seq-len", type=int, default=128)
    sp.add_argument("--micro-batch", type=int, default=2)
    sp.add_argument("--grad-accum", type=int, default=2)
    sp.add_argument("--warmup", type=int, default=10)
    sp.add_argument("--val-blocks", type=int, default=32)
    sp.add_argument("--compute-dtype", default="bfloat16", choices=["bfloat16", "float32"])
    sp.add_argument("--document-boundary", choices=["separator", "eos"], default="separator")
    sp.add_argument("--validation-policy", choices=["document-source-disjoint", "legacy-tail-split"], default="document-source-disjoint")
    sp.add_argument("--allow-legacy-validation", action="store_true")
    sp.add_argument("--require-prospective-validation", action="store_true")
    sp.set_defaults(func=cmd_init_state)

    sp = sub.add_parser(
        "optimizer-check",
        help="validate an explicit parent's optimizer continuation state (read-only)",
    )
    sp.add_argument("--parent", required=True, help="committed parent version whose optimizer state is checked")
    sp.add_argument(
        "--carry-rng-state",
        dest="carry_rng_state",
        action="store_true",
        help="also require and validate restore-ability of the parent RNG state",
    )
    sp.add_argument("--out", default=str(store_root()))
    sp.set_defaults(func=cmd_optimizer_check)

    sp = sub.add_parser(
        "corpus-info",
        help="preflight: can this corpus form one block at --seq-len?",
    )
    sp.add_argument("--parent", required=True, help="committed parent version whose tokenizer is used")
    sp.add_argument("--corpus", required=True, nargs="+", help="fixture .txt or .jsonl")
    sp.add_argument("--seq-len", type=int, default=128)
    sp.add_argument("--val-blocks", type=int, default=0)
    sp.add_argument(
        "--validation-policy",
        choices=["document-source-disjoint", "legacy-tail-split"],
        default="document-source-disjoint",
    )
    sp.add_argument(
        "--require-prospective-validation",
        action="store_true",
        help="assert validation came from a prospective Node partition (must pair with "
        "document-source-disjoint)",
    )
    sp.add_argument(
        "--document-boundary",
        dest="document_boundary",
        choices=["separator", "eos"],
        default="separator",
    )
    sp.add_argument("--out", default=str(store_root()))
    sp.set_defaults(func=cmd_corpus_info)

    sp = sub.add_parser(
        "publish",
        help="commit-on-promotion: promote a staged candidate into an immutable vNNN",
    )
    sp.add_argument("--version", required=True, help="staged candidate to publish, e.g. v005")
    sp.add_argument("--out", default=str(store_root()))
    sp.set_defaults(func=cmd_publish)

    sp = sub.add_parser(
        "discard",
        help="commit-on-promotion: discard a staged candidate (optionally keeping its record)",
    )
    sp.add_argument("--version", required=True, help="staged candidate to discard, e.g. v005")
    sp.add_argument(
        "--keep-record",
        dest="keep_record",
        default=None,
        help="copy the small provenance record here before removing the checkpoint",
    )
    sp.add_argument("--out", default=str(store_root()))
    sp.set_defaults(func=cmd_discard)

    sp = sub.add_parser("eval", help="evaluate a committed version (check 8)")
    common(sp)
    sp.add_argument("--version", required=True, help="committed version to evaluate, e.g. v002")
    source = sp.add_mutually_exclusive_group(required=True)
    source.add_argument("--corpus", nargs="+", help="fixture .txt or .jsonl path(s)")
    source.add_argument("--eval-set", dest="eval_set", help="frozen eval-set .jsonl path")
    sp.add_argument("--seq-len", type=int, default=128)
    sp.add_argument(
        "--document-boundary",
        dest="document_boundary",
        choices=["separator", "eos"],
        default="separator",
        help="separator keeps concatenate-chunk-v1; eos inserts the tokenizer EOS after every document",
    )
    sp.add_argument("--micro-batch", type=int, default=2)
    sp.add_argument("--device", default="auto", help="auto | cpu | cuda")
    sp.add_argument(
        "--verify-weights",
        action="store_true",
        help="re-hash loaded tensors against the manifest (check 6)",
    )
    sp.add_argument(
        "--staged",
        action="store_true",
        help="evaluate a staged (unpublished) candidate directory instead of a committed version",
    )
    sp.add_argument(
        "--per-document",
        dest="per_document",
        action="store_true",
        help="also score each document separately (paired promotion evidence)",
    )
    sp.set_defaults(func=cmd_eval)

    sp = sub.add_parser("generate", help="decode from a committed version (check 11)")
    common(sp)
    sp.add_argument("--version", required=True, help="committed version to generate from")
    sp.add_argument("--prompt", required=True)
    sp.add_argument("--max-new-tokens", type=int, default=32)
    sp.add_argument("--repetition-penalty", dest="repetition_penalty", type=float, default=1.0,
                    help="1.0 disables; values >1 penalise repeated tokens")
    sp.add_argument("--no-repeat-ngram-size", dest="no_repeat_ngram_size", type=int, default=0,
                    help="0 disables; e.g. 3 forbids repeating any 3-token sequence")
    sp.add_argument("--temperature", type=float, default=0.0, help="0 = greedy")
    sp.add_argument("--top-p", type=float, default=0.95)
    sp.add_argument("--seed", type=int, default=0)
    sp.add_argument("--device", default="auto", help="auto | cpu | cuda")
    sp.set_defaults(func=cmd_generate)

    sp = sub.add_parser("generate-quality", help="repetition regression check over fixed held-out prompts")
    common(sp)
    sp.add_argument("--version", required=True, help="committed version to measure")
    sp.add_argument("--max-new-tokens", type=int, default=32)
    sp.add_argument("--repetition-penalty", dest="repetition_penalty", type=float, default=1.0,
                    help="1.0 disables; values >1 penalise repeated tokens")
    sp.add_argument("--no-repeat-ngram-size", dest="no_repeat_ngram_size", type=int, default=0,
                    help="0 disables; e.g. 3 forbids repeating any 3-token sequence")
    sp.add_argument("--device", default="auto", help="auto | cpu | cuda")
    sp.set_defaults(func=cmd_generate_quality)

    sp = sub.add_parser(
        "generate-diagnostics",
        help="token-id repetition, next-token, and EOS diagnostics over a versioned prompt suite",
    )
    common(sp)
    sp.add_argument("--version", required=True, help="committed version to measure")
    sp.add_argument("--prompt-suite", dest="prompt_suite", default="generation-prompts-v2")
    sp.add_argument("--max-new-tokens", type=int, default=32)
    sp.add_argument(
        "--positions",
        nargs="*",
        type=int,
        default=None,
        help="generated-token positions at which to retain full top-k distributions",
    )
    sp.add_argument(
        "--classify",
        action="store_true",
        help="apply advisory degeneration thresholds; raw metrics are always reported",
    )
    sp.add_argument("--unique-token-floor", dest="unique_token_floor", type=float, default=0.35)
    sp.add_argument("--unique-bigram-floor", dest="unique_bigram_floor", type=float, default=0.45)
    sp.add_argument(
        "--repeated-bigram-ceiling",
        dest="repeated_bigram_ceiling",
        type=float,
        default=0.55,
    )
    sp.add_argument("--max-run-ceiling", dest="max_run_ceiling", type=int, default=4)
    sp.add_argument(
        "--cycle-min-repetitions",
        dest="cycle_min_repetitions",
        type=int,
        default=3,
    )
    sp.add_argument("--cycle-min-period", dest="cycle_min_period", type=int, default=2)
    sp.add_argument("--cycle-max-period", dest="cycle_max_period", type=int, default=8)
    sp.add_argument(
        "--cycle-coverage-floor",
        dest="cycle_coverage_floor",
        type=int,
        default=6,
    )
    sp.add_argument("--device", default="auto", help="auto | cpu | cuda")
    sp.set_defaults(func=cmd_generate_diagnostics)

    sp = sub.add_parser("diff", help="explain the difference between two versions (check 10)")
    common(sp)
    sp.add_argument("--a", required=True, help="first committed version, e.g. v001")
    sp.add_argument("--b", required=True, help="second committed version, e.g. v002")
    source = sp.add_mutually_exclusive_group(required=False)
    source.add_argument("--corpus", nargs="+", help="optional corpus to compare eval loss on")
    source.add_argument("--eval-set", dest="eval_set", help="optional frozen eval-set .jsonl")
    sp.add_argument("--seq-len", type=int, default=128)
    sp.add_argument(
        "--document-boundary",
        dest="document_boundary",
        choices=["separator", "eos"],
        default="separator",
        help="separator keeps concatenate-chunk-v1; eos inserts the tokenizer EOS after every document",
    )
    sp.add_argument("--micro-batch", type=int, default=2)
    sp.add_argument("--tolerance", type=float, default=1e-9, help="parameter materiality floor")
    sp.add_argument("--device", default="auto", help="auto | cpu | cuda")
    sp.set_defaults(func=cmd_diff)

    sp = sub.add_parser(
        "export",
        help="copy a committed version to a content-addressed directory (distribution, not serving)",
    )
    common(sp)
    sp.add_argument("--version", required=True, help="committed version to export, e.g. v002")
    sp.add_argument("--dest", default=str(DEFAULT_EXPORT), help="export root directory")
    sp.set_defaults(func=cmd_export)

    sp = sub.add_parser("verify-export", help="re-check an export's SHA256SUMS")
    sp.add_argument("--path", required=True, help="export directory to verify")
    sp.set_defaults(func=cmd_verify_export)

    pr = sub.add_parser(
        "prune",
        help="retention: remove published versions outside the retained window (DRY RUN by default)",
    )
    common(pr)
    pr.add_argument(
        "--keep",
        type=int,
        default=PRUNE_DEFAULT_KEEP,
        help=f"how many of the most recent published versions to retain (default {PRUNE_DEFAULT_KEEP}); "
        "the active version is ALWAYS retained, even outside this window",
    )
    pr.add_argument(
        "--protect",
        action="append",
        default=[],
        help="version to retain regardless of the window; repeatable",
    )
    pr.add_argument(
        "--confirm",
        action="store_true",
        help="ACTUALLY DELETE. Without this flag the run is a dry run and removes nothing.",
    )
    pr.add_argument(
        "--allow-resume-loss",
        dest="allow_resume_loss",
        action="store_true",
        help="permit discarding resumable training state that pruning would otherwise remove",
    )
    pr.set_defaults(func=cmd_prune)

    prr = sub.add_parser(
        "prune-runs",
        help="retention for _runs/ resume-state pickles (DRY RUN by default)",
    )
    common(prr)
    prr.add_argument(
        "--keep",
        type=int,
        default=int(os.environ.get("SMA_PRUNE_KEEP", RUNS_PRUNE_DEFAULT_KEEP)),
        help=f"how many of the most recent published versions keep their resume state "
        f"(default {RUNS_PRUNE_DEFAULT_KEEP}, override with $SMA_PRUNE_KEEP); the active version is always kept",
    )
    prr.add_argument(
        "--protect",
        action="append",
        default=[],
        help="keep this version's resume state regardless of the window; repeatable",
    )
    prr.add_argument(
        "--confirm",
        action="store_true",
        help="ACTUALLY DELETE the stale resume-state pickles. Without this flag it is a dry run.",
    )
    prr.add_argument(
        "--run-lock",
        dest="run_lock",
        default=None,
        help="path to the trainer's external lock file (e.g. the Node registry RUN.lock); "
        "a live lock refuses destructive execution. Defaults to $SMA_RUN_LOCK.",
    )
    prr.set_defaults(func=cmd_prune_runs)

    ps = sub.add_parser(
        "prune-status",
        help="read-only disk/store retention report (bytes, eligible, protected, last run, thresholds)",
    )
    common(ps)
    ps.add_argument("--keep", type=int, default=int(os.environ.get("SMA_PRUNE_KEEP", RUNS_PRUNE_DEFAULT_KEEP)))
    ps.add_argument(
        "--warn-pct", type=float, default=float(os.environ.get("SMA_DISK_WARN_PCT", 80.0)),
        help="filesystem used-percent that raises a warning (default 80; $SMA_DISK_WARN_PCT)",
    )
    ps.add_argument(
        "--crit-pct", type=float, default=float(os.environ.get("SMA_DISK_CRIT_PCT", 90.0)),
        help="filesystem used-percent that raises a critical (default 90; $SMA_DISK_CRIT_PCT)",
    )
    ps.set_defaults(func=cmd_prune_status)

    pl = sub.add_parser("prune-log", help="the durable record of pruning decisions and outcomes")
    common(pl)
    pl.set_defaults(func=cmd_prune_log)

    act = sub.add_parser(
        "active",
        help="show or set which version a server serves (the one mutable pointer)",
    )
    common(act)
    act.add_argument("--set", dest="set_to", default=None, help="activate this committed version")
    act.add_argument("--models", default=str(DEFAULT_REPO_MODELS), help="git-tracked record mirror")
    act.add_argument("--sync", action="store_true", help="mirror every version's record into git")
    act.set_defaults(func=cmd_active)

    wrk = sub.add_parser(
        "working",
        help="show or set the cumulative-learning pointer (never used for serving)",
    )
    common(wrk)
    wrk.add_argument("--set", dest="set_to", default=None, help="committed working version to select")
    wrk.add_argument("--set-last-good", dest="set_last_good", default=None, help="committed rollback version to select")
    wrk.add_argument("--meta", default=None, help="JSON object of guard/metrics metadata to record")
    wrk.set_defaults(func=cmd_working)

    from . import preflight as preflight_mod

    sp = sub.add_parser(
        "preflight",
        help="Phase 2: budget memory/portability before a long run (read-only)",
    )
    common(sp)
    sp.add_argument("--config", default="3b", choices=list(configs.CONFIG_NAMES))
    sp.add_argument("--optimizer", default="adamw", choices=list(preflight_mod.OPTIMIZERS))
    sp.add_argument("--storage-dtype", dest="storage_dtype", default="bfloat16", choices=["bfloat16", "float32"])
    sp.add_argument("--compute-dtype", dest="compute_dtype", default="bfloat16", choices=["bfloat16", "float32"])
    sp.add_argument("--seq-len", dest="seq_len", type=int, default=8192)
    sp.add_argument("--micro-batch", dest="micro_batch", type=int, default=1)
    sp.add_argument("--grad-checkpointing", dest="grad_checkpointing", action="store_true")
    sp.add_argument("--resume-from", dest="resume_from", default=None, help="version whose backend is reconciled")
    sp.add_argument("--allow-cross-vendor", dest="allow_cross_vendor", action="store_true")
    sp.add_argument("--counts-only", dest="counts_only", action="store_true", help="skip the bf16 timing probe (reported as a warning)")
    sp.set_defaults(func=cmd_preflight)

    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    try:
        payload = args.func(args)
        _emit(payload)
        exit_code = payload.get("exitCode", 0) if isinstance(payload, dict) else 0
        return int(exit_code)
    except NotImplementedError as exc:
        _log(f"not implemented: {exc}")
        _emit({"ok": False, "verb": args.verb, "error": str(exc), "kind": "not_implemented"})
        return 2
    except Exception as exc:  # noqa: BLE001 — the contract is one JSON object, always
        import traceback

        traceback.print_exc(file=sys.stderr)
        _emit({"ok": False, "verb": getattr(args, "verb", None), "error": str(exc), "kind": type(exc).__name__})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
