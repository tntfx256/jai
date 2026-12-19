import { CouldntStartScreen, PlannerEmptyScreen, StartingScreen } from "@jai/phone-ui/screens";
import { useBoot } from "./boot.ts";
import { navigation, useNavigation } from "./nav.ts";
import { platformOf } from "./platform.ts";
import { ChatsTab } from "./screens/ChatsTab.tsx";
import { ChatScreen } from "./screens/ChatScreen.tsx";
import { AccountsPage } from "./screens/AccountsPage.tsx";
import { ModelPage } from "./screens/ModelPage.tsx";
import { NewChat } from "./screens/NewChat.tsx";
import { ProvidersPage } from "./screens/ProvidersPage.tsx";
import { SettingsTab } from "./screens/SettingsTab.tsx";
import { UndoHost } from "./undo.tsx";
import { PhoneViewContext, usePhone, usePhoneView } from "./state.ts";

const platform = platformOf();

/** What the page shows: starting, the reason it could not, or the three tabs (the Planner and Settings tabs come with P5 and P4c). */
export function App() {
  const boot = useBoot();
  if (boot.state === "failed") return <CouldntStartScreen onRetry={() => location.reload()} />;
  if (boot.state === "starting") return <StartingScreen platform={platform} />;
  return <Ready />;
}

/** The engine is up. The chat list's state is held here, above the tabs, so a tab or a page that is left keeps it. */
function Ready() {
  const state = usePhone();
  const view = usePhoneView(state);
  const page = useNavigation();
  return (
    <PhoneViewContext.Provider value={view}>
      <UndoHost>
        {view.recovering && (
          <div
            role="status"
            className="fixed inset-x-0 top-0 z-50 bg-background p-3 text-center text-sm text-foreground"
          >
            Connection interrupted. Refreshing chat.
          </div>
        )}
        {page.tab === "planner" ? (
          <PlannerEmptyScreen
            platform={platform}
            onConnect={() => navigation.openTab("settings")}
            onTab={navigation.openTab}
          />
        ) : page.tab === "settings" ? (
          page.page === "providers" ? (
            <ProvidersPage platform={platform} />
          ) : page.page === "accounts" ? (
            <AccountsPage platform={platform} />
          ) : page.page === "model" ? (
            <ModelPage platform={platform} />
          ) : (
            <SettingsTab platform={platform} />
          )
        ) : page.page === "new-chat" ? (
          <NewChat platform={platform} />
        ) : page.page === "chat" && page.chatId ? (
          view.data.phase === "ready" ? (
            <ChatScreen key={page.chatId} platform={platform} chatId={page.chatId} />
          ) : view.data.phase === "failed" ? (
            <CouldntStartScreen onRetry={() => location.reload()} />
          ) : (
            <StartingScreen platform={platform} />
          )
        ) : (
          <ChatsTab platform={platform} />
        )}
      </UndoHost>
    </PhoneViewContext.Provider>
  );
}
