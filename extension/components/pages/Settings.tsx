// The settings page: everything there is to set, in one place. The theme is
// kept by the browser and changes at once. The rest is kept by the daemon and
// is saved together.

import { useEffect, useState } from "react";
import { MonitorIcon, MoonIcon, SunIcon } from "lucide-react";

import { type StorageShape, getKey, setKey } from "../../utils/daemon/storage";
import { useDaemon } from "../../utils/daemon/use-daemon";
import { Connection } from "./Connection";
import { DaemonSettings } from "./DaemonSettings";
import { Cards, Section, StatusDot } from "./fields";
import { DOTS, STATUS } from "./status";
import { usePage } from "./usePage";

export function Settings() {
  usePage();
  const [daemon, refresh] = useDaemon();
  return (
    <div className="min-h-screen bg-muted text-sm text-foreground">
      <header className="sticky top-0 z-10 border-b bg-background">
        <div className="mx-auto flex h-14 max-w-2xl items-center gap-2.5 px-5">
          <span className="grid size-7 place-items-center rounded-full border text-[0.6875rem] font-semibold">
            CR
          </span>
          <h1 className="font-semibold">Libre CR settings</h1>
          <span className="ml-auto flex items-center gap-2 text-[0.8125rem] text-muted-foreground">
            <StatusDot state={DOTS[daemon.status]} />
            {STATUS[daemon.status]}
          </span>
        </div>
      </header>
      <main className="mx-auto flex max-w-2xl flex-col gap-9 px-5 pt-8 pb-28">
        <Connection daemon={daemon} refresh={refresh} />
        {daemon.status === "connected" ? (
          <DaemonSettings
            // Another daemon is another form.
            key={daemon.endpoint}
            client={daemon.client}
            saved={daemon.config}
            refresh={refresh}
          />
        ) : null}
        <Appearance />
        {daemon.status === "not_paired" || daemon.status === "problem" ? (
          <p className="text-center text-[0.8125rem] text-muted-foreground">
            The model, your instructions and the context limits show up here once the daemon is
            connected.
          </p>
        ) : null}
      </main>
    </div>
  );
}

type ThemeChoice = NonNullable<StorageShape["ui.theme_override"]>;

function Appearance() {
  const [theme, setTheme] = useState<ThemeChoice>("system");
  useEffect(() => {
    void getKey("ui.theme_override").then((t) => t && setTheme(t));
  }, []);
  return (
    <Section title="Appearance" description="The theme of the panel. Changes apply right away.">
      <Cards
        label="Theme"
        className="sm:grid-cols-3"
        value={theme}
        onChange={(t) => {
          setTheme(t);
          void setKey("ui.theme_override", t);
        }}
        options={[
          { value: "system", title: "Match GitHub", icon: <MonitorIcon /> },
          { value: "light", title: "Light", icon: <SunIcon /> },
          { value: "dark", title: "Dark", icon: <MoonIcon /> },
        ]}
      />
    </Section>
  );
}
