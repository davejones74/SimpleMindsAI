from __future__ import annotations

import copy

import pytest

from sma import brain as brain_mod
from sma import train as train_mod


def _valid_rng():
    return train_mod._jsonable_rng(train_mod.capture_rng_state())


def test_rng_probe_restores_and_does_not_perturb_process_rng():
    before = _valid_rng()
    state = copy.deepcopy(before)
    probe = brain_mod._rng_probe(state)
    after = _valid_rng()
    assert probe["restored"] == state
    assert probe["processUnperturbed"] is True
    assert after == before


@pytest.mark.parametrize("component", ["python", "numpy", "torch"])
def test_rng_probe_rejects_each_malformed_component(component):
    before = _valid_rng()
    state = copy.deepcopy(before)
    if component == "torch":
        state["torch"] = []
    else:
        state[component] = []
    with pytest.raises(Exception):
        brain_mod._rng_probe(state)
    assert _valid_rng() == before


def test_rng_probe_rejects_malformed_cuda_component_when_supported():
    import torch

    if not torch.cuda.is_available() or "torchCuda" not in _valid_rng():
        pytest.skip("CUDA RNG state is not supported on this runtime")
    before = _valid_rng()
    state = copy.deepcopy(before)
    state["torchCuda"] = [[]]
    with pytest.raises(Exception):
        brain_mod._rng_probe(state)
    assert _valid_rng() == before


def _optimizer_state(step):
    return {"state": {i: {"step": step, "exp_avg": None, "exp_avg_sq": None} for i in range(3)}}


def test_optimizer_step_summary_reports_consistent_counter():
    summary = train_mod.optimizer_step_summary(_optimizer_state(2471))
    assert summary["adamwStepCounter"] == 2471
    assert summary["adamwStepCounterConsistent"] is True
    assert summary["adamwStepCounterValues"] == [2471]
    assert summary["adamwStepCounterEntries"] == 3


def test_optimizer_step_summary_does_not_invent_global_counter_for_mixed_values():
    state = {"state": {0: {"step": 2471}, 1: {"step": 2472}}}
    summary = train_mod.optimizer_step_summary(state)
    assert summary["adamwStepCounter"] is None
    assert summary["adamwStepCounterConsistent"] is False
    assert summary["adamwStepCounterValues"] == [2471, 2472]
