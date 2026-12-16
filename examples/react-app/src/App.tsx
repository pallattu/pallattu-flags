import {
  FlagsProvider,
  useBooleanFlag,
  useFlagsClient,
  useStringFlag,
} from "@pallattu/flags-react";

function Dashboard() {
  const client = useFlagsClient();
  const betaEnabled = useBooleanFlag("beta-dashboard", false);
  const banner = useStringFlag("welcome-copy", "Welcome");

  return (
    <main>
      <h1>{banner}</h1>
      <p>Beta dashboard: {betaEnabled ? "Enabled" : "Disabled"}</p>
      <button
        type="button"
        onClick={() => client.setContext({ targetingKey: "user-123", plan: "pro" })}
      >
        Switch to Pro Context
      </button>
    </main>
  );
}

export function App() {
  return (
    <FlagsProvider
      options={{
        serverUrl: "http://localhost:8080",
        apiKey: "cli_your_client_key",
        context: { targetingKey: "user-123", plan: "free" },
        syncMode: "sse",
      }}
    >
      <Dashboard />
    </FlagsProvider>
  );
}
