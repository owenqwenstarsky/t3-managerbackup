// Tests run the env scripts (configure-agents.sh, configure-mcp.sh,
// agent-guidance.sh) with { ...process.env, HOME: <tmp> }. Inside a T3
// environment the agent's own T3CODE_HOME and T3M_DASHBOARD_URL leak through
// and point configure-agents.sh at the real ~/.t3/userdata/settings.json,
// overwriting it (and racing between test files). The scripts' defaults also
// read the container's real /etc/t3m-mcp/hub.json. Tests that need any of
// these set them explicitly.
for (const name of ["T3CODE_HOME", "T3M_DASHBOARD_URL"]) delete process.env[name];
process.env.T3M_HUB_CONFIG = "/nonexistent/t3m-test/hub.json";
