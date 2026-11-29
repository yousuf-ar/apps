
from workers import WorkerEntrypoint, Response


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        url = request.url
        path = url.split("?", 1)[0].rstrip("/")

        # Browsers request this automatically.
        # Do not initialize FastAPI for it.
        if path.endswith("/favicon.ico"):
            return Response("", status=204)

        # Health check without loading FastAPI.
        if path.endswith("/healthz"):
            return Response.json({"ok": True})

        # Reject unrelated paths before loading dependencies.
        if "/api/" not in path:
            return Response.json(
                {"detail": "Not Found"},
                status=404
            )

        # Import after Worker startup because FastAPI's
        # telemetry initialization requires runtime entropy.
        from api import app
        from workers import asgi

        return await asgi.fetch(
            app,
            request,
            self.env
        )
