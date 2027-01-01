# Starter template for a ShimShimma python_venv shim.
# Runs inside an isolated virtualenv (uv or python3 -m venv).
# Any OpenAI-compatible SDK (openai, google-adk, dspy, instructor) automatically
# inherits OPENAI_BASE_URL pointing at ShimShimma's localhost IoC Mailbox Proxy.
import platform


def ready(ctx):
    ctx["logger"].info("Checking Python shim runtime", {"python": platform.python_version()})
    return {
        "ready": True,
        "summary": f"example-python-shim ready on Python {platform.python_version()}",
        "checks": [
            {"name": "python_runtime", "ok": True, "detail": platform.python_version()},
        ],
    }


def run(input_data, ctx):
    params = input_data.get("params", {}) if isinstance(input_data, dict) else {}
    text = str(params.get("text", "")).strip()
    if not text:
        ctx["logger"].warn("Missing required text parameter")
        return {"status": "failed", "summary": "Missing required 'text' parameter.", "outputs": []}

    words = text.split()
    ctx["logger"].info("Analyzed text in Python", {"word_count": len(words), "char_count": len(text)})
    return {
        "status": "succeeded",
        "summary": f"Analyzed {len(words)} word(s) in Python",
        "outputs": [
            {
                "name": "result.json",
                "mime_type": "application/json",
                "inline_value": {
                    "upper": text.upper(),
                    "word_count": len(words),
                    "char_count": len(text),
                    "python_version": platform.python_version(),
                },
            }
        ],
        "metrics": {"word_count": len(words), "char_count": len(text)},
    }
