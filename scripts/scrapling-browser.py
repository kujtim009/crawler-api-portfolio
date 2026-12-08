"""Execute one ordinary DynamicFetcher request on a Node-owned Chromium instance."""
import json
import sys
import time


def emit(kind, **fields):
    print(json.dumps({"type": kind, **fields}, ensure_ascii=True, allow_nan=False), flush=True)


def run(job):
    from scrapling.fetchers import DynamicFetcher

    last = {"response": None, "failure": None, "navigated": False}
    finished = {}
    captures = []
    captured_bytes = 0
    clock = lambda: int(time.monotonic() * 1000)

    def remaining(maximum=None):
        timeout = int(job["deadline"] - time.time() * 1000)
        if timeout <= 0:
            raise TimeoutError("Scrapling request deadline exceeded.")
        return min(timeout, maximum) if maximum else timeout

    def setup(page):
        def main(req):
            return req.is_navigation_request() and req.frame == page.main_frame

        def on_response(resp):
            nonlocal captured_bytes
            req = resp.request
            if main(req):
                last.update(response=resp, failure=None)
            if not job["capture"] or req.resource_type not in ("xhr", "fetch") or len(captures) >= 50:
                return
            mime = resp.headers.get("content-type", "")
            item = {"url": resp.url, "method": req.method, "status": resp.status, "mime_type": mime, "body_size": 0}
            captures.append(item)
            if resp.status >= 400 or not any(t in mime for t in ("text", "json", "xml")):
                return
            # Skip unbounded or streaming responses. Capture metadata even when the body is omitted.
            size = resp.headers.get("content-length", "")
            if not size.isdigit() or int(size) > 512 * 1024 or captured_bytes + int(size) > 5 * 1024 * 1024:
                return
            try:
                data = resp.body()
                item["body_size"] = len(data)
                if len(data) <= 512 * 1024 and captured_bytes + len(data) <= 5 * 1024 * 1024:
                    item["body"] = data.decode("utf-8", "replace")
                    captured_bytes += len(data)
            except Exception:
                pass

        page.on("response", on_response)
        page.on("requestfailed", lambda req: last.update(failure=req.failure) if main(req) else None)
        page.on("framenavigated", lambda frame: last.update(navigated=True) if frame == page.main_frame else None)
        last["setup"] = True

    def checkpoint(page):
        page.wait_for_load_state("domcontentloaded", timeout=remaining())
        if last["failure"]:
            raise RuntimeError("Main-document navigation failed: " + str(last["failure"]))
        response = last["response"]
        if response is None:
            raise RuntimeError("Missing main-document response.")
        html = page.content()
        if len(html.encode("utf-8")) > job["limit"]:
            raise ValueError("Rendered document exceeds the response size limit.")
        emit("document", status=response.status, url=page.url, headers=response.headers, html=html)
        return json.loads(input())["allowed"]

    def act(page, step):
        kind = step["type"]
        target = page.locator(step["selector"]).first if step.get("selector") else None
        timeout = remaining(step.get("timeout_ms", 5000))
        if kind != "wait_for_navigation":
            last["navigated"] = False
        if kind == "fill":
            if step.get("clear", True):
                target.fill("", timeout=timeout)
            target.press_sequentially(step["value"], delay=step.get("delay_ms", 0), timeout=timeout)
        elif kind == "click":
            if step.get("ignore_if_not_visible"):
                from playwright.sync_api import TimeoutError as WaitTimeout
                try:
                    target.wait_for(state="visible", timeout=timeout)
                except WaitTimeout:
                    return
            target.click(timeout=remaining(timeout))
        elif kind == "select":
            target.select_option(step["value"], timeout=timeout)
        elif kind == "wait_for_selector":
            target.wait_for(state=step.get("state", "visible"), timeout=timeout)
        elif kind == "press_key":
            if target:
                target.press(step["key"], timeout=timeout)
            else:
                page.keyboard.press(step["key"])
        elif kind == "wait":
            page.wait_for_timeout(min(remaining(), step["duration_ms"]))
            remaining()
        elif kind == "scroll":
            if target:
                target.scroll_into_view_if_needed(timeout=timeout)
            else:
                dx, dy = {"left": (-1, 0), "right": (1, 0), "up": (0, -1), "down": (0, 1)}[step.get("direction", "down")]
                distance = step.get("amount_px", 500)
                page.evaluate("v => window.scrollBy(v[0], v[1])", [dx * distance, dy * distance])
        elif kind == "evaluate":
            value = page.evaluate(step["script"])
            if len(json.dumps(value, allow_nan=False)) > 512 * 1024:
                raise ValueError("Action value exceeds the size limit.")
            return value
        elif kind == "wait_for_navigation":
            if not last["navigated"]:
                page.wait_for_event("framenavigated", predicate=lambda frame: frame == page.main_frame, timeout=timeout)
            page.wait_for_load_state("domcontentloaded", timeout=remaining(timeout))
        else:
            raise ValueError("Unsupported page action.")

    def process_page(page):
        # DynamicFetcher logs exceptions from callbacks. Save the outcome explicitly
        # so even a later library-level HTTP 200 cannot hide a callback error.
        try:
            if not last.get("setup"):
                raise RuntimeError("Scrapling could not initialize document tracking.")
            allowed = checkpoint(page)
            actions = job["actions"]
            if actions and allowed:
                started = clock()
                result = {"total_actions": len(actions), "failed": 0, "completed": 0, "steps": []}
                finished["actions"] = result
                for index, action in enumerate(actions):
                    before = clock()
                    step = {"step": index, "type": action["type"], "success": False}
                    result["steps"].append(step)
                    try:
                        value = act(page, action)
                        if action.get("delay_after_ms"):
                            page.wait_for_timeout(min(remaining(), action["delay_after_ms"]))
                        remaining()
                        if value is not None:
                            step["return_value"] = value
                        result["completed"] += 1
                        step["success"] = True
                    except Exception as exc:
                        step["error"] = str(exc)[:500]
                        result["failed"] += 1
                    step["duration_ms"] = clock() - before
                    allowed = checkpoint(page)
                    if not allowed or (not step["success"] and job["strict"]):
                        break
                result["total_duration_ms"] = clock() - started
            if allowed and job.get("selector") and not finished.get("actions", {}).get("failed"):
                page.locator(job["selector"]).first.wait_for(state="visible", timeout=remaining())
                checkpoint(page)
            finished["cookies"] = page.context.cookies()
            if job["capture"]:
                finished["captures"] = captures
        except Exception as exc:
            finished["error"] = str(exc)[:700]

    DynamicFetcher.fetch(
        job["url"], cdp_url=job["endpoint"], retries=1, google_search=False,
        timeout=remaining(), load_dom=True, network_idle=False, cookies=job["cookies"],
        additional_args={"ignore_https_errors": False, "service_workers": "block", "accept_downloads": False,
                         "user_agent": None, "locale": None, "device_scale_factor": 1, "color_scheme": None},
        page_setup=setup, page_action=process_page,
    )
    if "error" in finished:
        emit("error", message=finished.pop("error"))
        finished.setdefault("cookies", [])
    elif "cookies" not in finished:
        raise RuntimeError("Scrapling did not complete its page callback.")
    emit("complete", **finished)


if __name__ == "__main__":
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        run(json.loads(input()))
    except ImportError:
        emit("error", message="Install the pinned dependencies from scripts/scrapling-requirements.txt using SCRAPLING_PYTHON.")
        sys.exit(1)
    except Exception as exc:
        emit("error", message=str(exc)[:700])
        sys.exit(1)
