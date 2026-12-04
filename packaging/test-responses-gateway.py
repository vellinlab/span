#!/usr/bin/env python3
"""Serve deterministic Responses API turns for a real App Server smoke test."""

import json
import sys
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import TCPServer


MODEL = "span-ci-model"
IMAGE_MODEL = "gpt-6.2-sol"
IMAGE_PROMPT = "Check the preview image."
PATCH = """*** Begin Patch
*** Add File: span-ci-result.txt
+Patched by the App Server.
*** End Patch"""
FIRST_PROMPT = "Create the fixture file."
SECOND_PROMPT = "Continue the existing fixture session."
FIRST_REPLY = "Fixture file created."
SECOND_REPLY = "Fixture session continued."
REVIEW_PROMPT = "Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings."
REVIEW_REPLY = "The modified heading no longer matches the documented section."
DELEGATE_PROMPT = "Check the preview child conversation."
CHILD_PROMPT = "Verify the keyboard navigation marker."
CHILD_REPLY = "The child verified the keyboard navigation marker."


class Responses(BaseHTTPRequestHandler):
    def do_POST(self):
        try:
            if self.path != "/v1/responses":
                raise ValueError(f"Unexpected endpoint {self.path}")
            request = json.loads(
                self.rfile.read(int(self.headers["Content-Length"]))
            )
            self.send_events(self.events(request))
        except (KeyError, StopIteration, ValueError) as error:
            self.send_error(400, str(error))

    def events(self, request):
        inputs = request["input"]
        user_text = [
            text["text"]
            for item in reversed(inputs)
            if item.get("role") == "user"
            for text in item["content"]
            if text.get("type") == "input_text"
        ]
        latest_prompt = user_text[0] if user_text else ""
        expected_models = (MODEL, IMAGE_MODEL) if latest_prompt == REVIEW_PROMPT else (
            (IMAGE_MODEL,) if latest_prompt == IMAGE_PROMPT else (MODEL,)
        )
        if request.get("model") not in expected_models:
            raise ValueError("Unexpected model in request")
        if CHILD_PROMPT in user_text:
            item = self.message("preview-child-reply", CHILD_REPLY)
        elif DELEGATE_PROMPT in user_text:
            item = self.delegation(request)
        elif latest_prompt == SECOND_PROMPT:
            if not any(
                item.get("role") == "assistant"
                and any(text.get("text") == FIRST_REPLY for text in item["content"])
                for item in inputs
            ):
                raise ValueError("The resumed request lost its previous assistant message")
            item = self.message("second-message", SECOND_REPLY)
        elif latest_prompt == FIRST_PROMPT:
            outputs = {
                item["call_id"]: json.dumps(item)
                for item in inputs
                if item.get("type") == "function_call_output"
            }
            if "span-approval" not in outputs:
                item = self.tool_call("span-approval", {
                    "cmd": "printf '%s\\n' approved > span-ci-approval.txt; cat span-ci-approval.txt",
                    "sandbox_permissions": "require_escalated",
                    "justification": "Write the approval marker in the test workspace.",
                })
            elif "approved" not in outputs["span-approval"]:
                raise ValueError("The approved command result was not sent back to the model")
            elif "span-patch" not in outputs:
                item = self.tool_call("span-patch", {"cmd": f"apply_patch <<'EOF'\n{PATCH}\nEOF\n"})
            elif "span-ci-result.txt" not in outputs["span-patch"]:
                raise ValueError("The patch result was not sent back to the model")
            else:
                item = self.message("first-message", FIRST_REPLY)
        elif latest_prompt == "Check the preview connection.":
            item = self.message("preview-message", "Span preview is connected.")
        elif latest_prompt == IMAGE_PROMPT:
            message = next(item for item in reversed(inputs) if item.get("role") == "user")
            images = [part for part in message["content"] if part.get("type") == "input_image"]
            if len(images) != 2 or not all(part.get("image_url", "").startswith("data:image/") for part in images):
                raise ValueError("The selected and pasted images did not both reach the model as image inputs")
            item = self.message("preview-image-message", "Span preview sent two images.")
        elif latest_prompt == REVIEW_PROMPT:
            workdir = next(
                line.removeprefix("  <cwd>").removesuffix("</cwd>")
                for message in inputs if message.get("role") == "user"
                for part in message["content"] if part.get("type") == "input_text"
                for line in part["text"].splitlines() if line.startswith("  <cwd>")
            )
            finding = {
                "title": "[P2] Keep the documented heading",
                "body": "Update the reference when changing the heading.",
                "confidence_score": 0.98,
                "priority": 2,
                "code_location": {
                    "absolute_file_path": str(Path(workdir) / "README.md"),
                    "line_range": {"start": 1, "end": 1},
                },
            }
            review = {"findings": [finding], "overall_correctness": "patch is incorrect",
                      "overall_explanation": REVIEW_REPLY, "overall_confidence_score": 0.98}
            item = self.message("preview-review-message", json.dumps(review))
        else:
            raise ValueError("Unexpected prompt in request")
        response_id = f"fixture-{self.server.responses + 1}"
        self.server.responses += 1
        usage = {"input_tokens": 20, "output_tokens": 5, "total_tokens": 25}
        return [
            {"type": "response.created", "response": {"id": response_id}},
            {"type": "response.output_item.done", "item": item},
            {"type": "response.completed", "response": {"id": response_id, "usage": usage}},
        ]

    @staticmethod
    def delegation(request):
        outputs = {item["call_id"]: item["output"] for item in request["input"]
                   if item.get("type") == "function_call_output"}
        if "span-spawn" not in outputs:
            if not any(tool.get("name") == "multi_agent_v1" and any(
                member.get("name") == "spawn_agent" for member in tool.get("tools", [])
            ) for tool in request.get("tools", [])):
                raise ValueError("Codex did not offer its native spawn_agent tool")
            return Responses.tool_call("span-spawn", {"message": CHILD_PROMPT}, "spawn_agent", "multi_agent_v1")
        agent_id = json.loads(outputs["span-spawn"])["agent_id"]
        if "span-wait" not in outputs:
            return Responses.tool_call("span-wait", {"targets": [agent_id], "timeout_ms": 10000}, "wait_agent", "multi_agent_v1")
        if CHILD_REPLY not in outputs["span-wait"]:
            raise ValueError("The native wait did not return the child's answer")
        return Responses.message("preview-parent-reply", "The parent received the delegated result.")

    @staticmethod
    def tool_call(call_id, arguments, name="exec_command", namespace=None):
        return {
            "type": "function_call",
            "call_id": call_id,
            "name": name,
            **({"namespace": namespace} if namespace else {}),
            "arguments": json.dumps(arguments),
        }

    @staticmethod
    def message(message_id, text):
        return {
            "type": "message",
            "id": message_id,
            "role": "assistant",
            "content": [{"type": "output_text", "text": text}],
        }

    def send_events(self, events):
        payload = "".join(f"data: {json.dumps(event)}\n\n" for event in events).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


# HTTPServer resolves its hostname during bind. This fixture only needs the loopback address.
with TCPServer(("127.0.0.1", 0), Responses) as server:
    server.responses = 0
    port_file = Path(sys.argv[1])
    pending = port_file.with_name(port_file.name + ".tmp")
    pending.write_text(str(server.server_address[1]), encoding="ascii")
    pending.replace(port_file)
    server.serve_forever()
