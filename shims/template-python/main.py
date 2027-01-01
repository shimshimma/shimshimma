# Conversational artifact-first starter template for a ShimShimma python_venv shim.
# Flow: take conversational input -> process in isolated Python venv -> return concise reply + rich artifact.
# OpenAI-compatible SDKs automatically inherit OPENAI_BASE_URL for Shim IoC routing.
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
    text = str(params.get("text") or params.get("prompt") or "").strip()
    if not text:
        ctx["logger"].warn("Missing required text input")
        return {"status": "failed", "summary": "Missing required 'text' input.", "outputs": []}

    words = text.split()
    upper = text.upper()


    reply = f"Processed {len(words)} word(s) in Python {platform.python_version()}."

    md_lines = [
        "# Python Shim Response",
        "",
        f"> {reply}",
        "",
        "## Input",
        text,
        "",
        "## Processed Output",
        "```text",
        upper,
        "```",
    ]

    ctx["logger"].info("Generated conversational artifact", {"word_count": len(words)})
    return {
        "status": "succeeded",
        "summary": reply,
        "outputs": [
            {
                "name": "response.md",
                "mime_type": "text/markdown",
                "inline_value": "\n".join(md_lines) + "\n",
            },
            {
                "name": "result.json",
                "mime_type": "application/json",
                "inline_value": {
                    "reply": reply,
                    "upper": upper,
                    "word_count": len(words),
                    "char_count": len(text),
                    "python_version": platform.python_version(),
                },
            },
        ],
        "metrics": {"word_count": len(words), "char_count": len(text)},
    }
