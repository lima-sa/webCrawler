import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Router as WouterRouter, Switch, Route } from "wouter";
import { Layout } from "@/components/layout";
import Home from "./pages/home";
import SessionsList from "./pages/sessions";
import SessionDetail from "./pages/session-detail";
import ViewerList from "./pages/viewer";
import ViewerSession from "./pages/viewer-session";
import NotFound from "./pages/not-found";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 0,
    },
  },
});

function Router() {
  return (
    <Switch>
      <Route path="/" component={Home} />
      <Route path="/sessions" component={SessionsList} />
      <Route path="/sessions/:id" component={SessionDetail} />
      <Route path="/viewer" component={ViewerList} />
      <Route path="/view/:id" component={ViewerSession} />
      <Route component={NotFound} />
    </Switch>
  );
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
        <Router />
      </WouterRouter>
    </QueryClientProvider>
  );
}
