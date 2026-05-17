from app.constants import LLM_PRICING_PER_M_TOKENS, compute_actual_cost_usd


def test_compute_cost_flash_lite_with_cache():
    usage = {"input_tokens": 3000, "output_tokens": 50, "cached_input_tokens": 2800}
    cost = compute_actual_cost_usd("gemini-2.5-flash-lite", usage)
    # fresh_input = 200 * 0.10/1e6 = 2.0e-5
    # cached      = 2800 * 0.01/1e6 = 2.8e-5
    # output      = 50 * 0.40/1e6  = 2.0e-5
    # total       = 6.8e-5
    assert cost is not None
    assert abs(cost - 6.8e-5) < 1e-9


def test_compute_cost_flash_with_cache():
    usage = {"input_tokens": 3000, "output_tokens": 50, "cached_input_tokens": 2800}
    cost = compute_actual_cost_usd("gemini-2.5-flash", usage)
    # fresh_input = 200 * 0.30/1e6 = 6.0e-5
    # cached      = 2800 * 0.03/1e6 = 8.4e-5
    # output      = 50 * 2.50/1e6   = 1.25e-4
    # total       = 2.69e-4
    assert cost is not None
    assert abs(cost - 2.69e-4) < 1e-8


def test_compute_cost_unknown_model_returns_none():
    usage = {"input_tokens": 1000, "output_tokens": 100, "cached_input_tokens": 0}
    assert compute_actual_cost_usd("bedrock-foo", usage) is None


def test_compute_cost_no_usage_returns_none():
    assert compute_actual_cost_usd("gemini-2.5-flash", None) is None
    assert compute_actual_cost_usd("gemini-2.5-flash", {}) is None


def test_compute_cost_empty_model_returns_none():
    assert compute_actual_cost_usd("", {"input_tokens": 100}) is None


def test_compute_cost_all_zero_usage():
    usage = {"input_tokens": 0, "output_tokens": 0, "cached_input_tokens": 0}
    assert compute_actual_cost_usd("gemini-2.5-flash", usage) == 0.0


def test_compute_cost_missing_keys_treated_as_zero():
    # Robust against providers that omit one of the counts entirely.
    assert compute_actual_cost_usd("gemini-2.5-flash-lite", {"input_tokens": 100}) is not None


def test_compute_cost_is_case_insensitive():
    usage = {"input_tokens": 100, "output_tokens": 10, "cached_input_tokens": 0}
    a = compute_actual_cost_usd("Gemini-2.5-Flash-Lite", usage)
    b = compute_actual_cost_usd("gemini-2.5-flash-lite", usage)
    assert a == b


def test_pricing_table_contains_production_models():
    # Production currently runs flash-lite for /predict; the prompt for
    # this PR also calls out flash + pro + 2.0-flash. Sanity-check that
    # the rate table holds the keys we expect.
    for k in ("gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-pro", "gemini-2.0-flash"):
        assert k in LLM_PRICING_PER_M_TOKENS
        rates = LLM_PRICING_PER_M_TOKENS[k]
        assert "input" in rates and "cached_input" in rates and "output" in rates
