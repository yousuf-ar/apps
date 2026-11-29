
from workers import WorkerEntrypoint


class Default(WorkerEntrypoint):
    async def fetch(self, request):
        # Import only after the Worker has started.
        import asgi
        from api import app

        return await asgi.fetch(app, request, self.env)
