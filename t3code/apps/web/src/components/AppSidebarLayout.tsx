import { useEffect, useMemo, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useShallow } from "zustand/react/shallow";

import type { DesktopTrayState } from "@t3tools/contracts";
import { scopeProjectRef } from "@t3tools/client-runtime";

import ThreadSidebar from "./Sidebar";
import { orderItemsByPreferredIds, resolveSidebarNewThreadEnvMode } from "./Sidebar.logic";
import { Sidebar, SidebarProvider, SidebarRail } from "./ui/sidebar";
import { getPrimaryKnownEnvironment } from "../environments/primary";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useSettings } from "../hooks/useSettings";
import { startNewLocalThreadFromContext } from "../lib/chatThreadActions";
import { getProjectOrderKey } from "../logicalProject";
import {
  getWsConnectionUiState,
  type WsConnectionUiState,
  useWsConnectionStatus,
} from "../rpc/wsConnectionState";
import { selectProjectsAcrossEnvironments, useStore } from "../store";
import {
  clearShortcutModifierState,
  syncShortcutModifierStateFromKeyboardEvent,
} from "../shortcutModifierState";
import { useUiStateStore } from "../uiStateStore";

const THREAD_SIDEBAR_WIDTH_STORAGE_KEY = "chat_thread_sidebar_width";
const THREAD_SIDEBAR_MIN_WIDTH = 13 * 16;
const THREAD_MAIN_CONTENT_MIN_WIDTH = 40 * 16;
const TRAY_RECENT_PROJECT_LIMIT = 5;

function resolveTrayStatus(uiState: WsConnectionUiState): DesktopTrayState["status"] {
  switch (uiState) {
    case "connected":
      return "connected";
    case "reconnecting":
    case "error":
      return "reconnecting";
    case "offline":
      return "disconnected";
    case "connecting":
      return "connecting";
  }
}

export function AppSidebarLayout({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const appSettings = useSettings();
  const wsConnectionStatus = useWsConnectionStatus();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const projects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const orderedProjects = useMemo(
    () =>
      orderItemsByPreferredIds({
        items: projects,
        preferredIds: projectOrder,
        getId: getProjectOrderKey,
      }),
    [projectOrder, projects],
  );

  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      syncShortcutModifierStateFromKeyboardEvent(event);
    };
    const onWindowKeyUp = (event: KeyboardEvent) => {
      syncShortcutModifierStateFromKeyboardEvent(event);
    };
    const onWindowBlur = () => {
      clearShortcutModifierState();
    };

    window.addEventListener("keydown", onWindowKeyDown, true);
    window.addEventListener("keyup", onWindowKeyUp, true);
    window.addEventListener("blur", onWindowBlur);

    return () => {
      window.removeEventListener("keydown", onWindowKeyDown, true);
      window.removeEventListener("keyup", onWindowKeyUp, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, []);

  useEffect(() => {
    const onMenuAction = window.desktopBridge?.onMenuAction;
    if (typeof onMenuAction !== "function") {
      return;
    }

    const unsubscribe = onMenuAction((action) => {
      if (action === "open-settings") {
        void navigate({ to: "/settings" });
        return;
      }
      if (action === "new-chat") {
        void startNewLocalThreadFromContext({
          activeDraftThread,
          activeThread,
          defaultProjectRef,
          defaultThreadEnvMode: resolveSidebarNewThreadEnvMode({
            defaultEnvMode: appSettings.defaultThreadEnvMode,
          }),
          handleNewThread,
        });
        return;
      }
      if (action.startsWith("open-project:")) {
        const projectName = action.slice("open-project:".length);
        const project = orderedProjects.find((candidate) => candidate.name === projectName);
        if (project) {
          void handleNewThread(scopeProjectRef(project.environmentId, project.id));
        }
      }
    });

    return () => {
      unsubscribe?.();
    };
  }, [
    activeDraftThread,
    activeThread,
    appSettings.defaultThreadEnvMode,
    defaultProjectRef,
    handleNewThread,
    navigate,
    orderedProjects,
  ]);

  useEffect(() => {
    const setTrayStatus = window.desktopBridge?.setTrayStatus;
    if (typeof setTrayStatus !== "function") {
      return;
    }

    const uiState = getWsConnectionUiState(wsConnectionStatus);
    const activeProject =
      (activeThread
        ? orderedProjects.find(
            (project) =>
              project.id === activeThread.projectId &&
              project.environmentId === activeThread.environmentId,
          )
        : undefined) ??
      (activeDraftThread
        ? orderedProjects.find(
            (project) =>
              project.id === activeDraftThread.projectId &&
              project.environmentId === activeDraftThread.environmentId,
          )
        : undefined) ??
      (defaultProjectRef
        ? orderedProjects.find(
            (project) =>
              project.id === defaultProjectRef.projectId &&
              project.environmentId === defaultProjectRef.environmentId,
          )
        : undefined) ??
      orderedProjects[0];
    const projectName = activeProject?.name ?? getPrimaryKnownEnvironment()?.label ?? null;

    void setTrayStatus({
      status: resolveTrayStatus(uiState),
      projectName,
      recentProjects: orderedProjects
        .slice(0, TRAY_RECENT_PROJECT_LIMIT)
        .map((project) => project.name),
    });
  }, [activeDraftThread, activeThread, defaultProjectRef, orderedProjects, wsConnectionStatus]);

  return (
    <SidebarProvider className="h-dvh! min-h-0!" defaultOpen>
      <Sidebar
        side="left"
        collapsible="offcanvas"
        className="border-r border-border bg-card text-foreground"
        resizable={{
          minWidth: THREAD_SIDEBAR_MIN_WIDTH,
          shouldAcceptWidth: ({ nextWidth, wrapper }) =>
            wrapper.clientWidth - nextWidth >= THREAD_MAIN_CONTENT_MIN_WIDTH,
          storageKey: THREAD_SIDEBAR_WIDTH_STORAGE_KEY,
        }}
      >
        <ThreadSidebar />
        <SidebarRail />
      </Sidebar>
      {children}
    </SidebarProvider>
  );
}
