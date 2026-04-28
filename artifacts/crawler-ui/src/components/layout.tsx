import React from "react";
import { Link, useLocation } from "wouter";
import { Bug, Activity, Search, Clock, Archive } from "lucide-react";
import { Button } from "@/components/ui/button";
import { clsx } from "clsx";

export function Layout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();

  const navItems = [
    { href: "/", label: "Crawler", icon: Activity },
    { href: "/sessions", label: "History", icon: Clock },
    { href: "/viewer", label: "Viewer", icon: Search },
  ];

  return (
    <div className="min-h-screen w-full flex flex-col bg-background text-foreground dark">
      <header className="h-14 border-b border-border bg-card/50 backdrop-blur-sm sticky top-0 z-50 flex items-center justify-between px-6">
        <div className="flex items-center gap-2">
          <Bug className="h-5 w-5 text-primary" />
          <span className="font-mono font-bold tracking-tight">SCRAPE_TERM</span>
        </div>
        
        <nav className="flex items-center gap-1">
          {navItems.map((item) => {
            const isActive = location === item.href || (item.href !== "/" && location.startsWith(item.href));
            return (
              <Link key={item.href} href={item.href} className="no-underline">
                <Button
                  variant={isActive ? "secondary" : "ghost"}
                  size="sm"
                  className={clsx(
                    "font-mono text-sm gap-2 rounded-none hover:bg-secondary/50",
                    isActive ? "text-primary" : "text-muted-foreground"
                  )}
                  data-testid={`nav-${item.label.toLowerCase()}`}
                >
                  <item.icon className="h-4 w-4" />
                  {item.label}
                </Button>
              </Link>
            );
          })}
        </nav>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto p-6 flex flex-col">
        {children}
      </main>
    </div>
  );
}
