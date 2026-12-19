"""Apply BB's --effort to resumed Freehand ACP sessions as well as new ones."""

from freehand import acp, cli


class BBServer(acp.Server):
    def open(self, params, *, load):
        result = super().open(params, load=load)
        effort = self.overrides.get("reasoning_effort")
        if load and effort is not None:
            # Match Freehand's interactive resume. Controller.configure would
            # also change the user's defaults outside this BB thread.
            agent = self.sessions[params["sessionId"]].ctl.agent
            agent.cfg["reasoning_effort"] = effort
        return result


if __name__ == "__main__":
    # acp.run constructs its Server directly. Keep Freehand's CLI and transport.
    acp.Server = BBServer
    raise SystemExit(cli.main())
