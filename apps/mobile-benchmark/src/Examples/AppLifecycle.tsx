import * as SecureStore from "expo-secure-store";
import { useEffect, useState } from "react";
import { AppState, Linking, Pressable, ScrollView, Text, TextInput, View } from "react-native";

import { lab } from "./labStyles";

const LAUNCH_KEY = "benchmark-launch-count";
const DRAFT_KEY = "benchmark-draft";

let launchCounted = false;

function storedLaunches(): number {
  const stored = Number(SecureStore.getItem(LAUNCH_KEY) ?? "0");
  return Number.isInteger(stored) ? stored : 0;
}

function countLaunch(): number {
  const stored = storedLaunches();
  if (launchCounted) return stored;
  launchCounted = true;
  SecureStore.setItem(LAUNCH_KEY, String(stored + 1));
  return stored + 1;
}

function readDraft(): string {
  const stored = SecureStore.getItem(DRAFT_KEY);
  if (stored === null) return "";
  const draft: unknown = JSON.parse(stored);
  return typeof draft === "string" ? draft : "";
}

function Status({ id, value }: { id: string; value: string | number }) {
  return (
    <Text testID={id} style={lab.status}>
      {id}: {value}
    </Text>
  );
}

export default function AppLifecycle() {
  const [launches, setLaunches] = useState(countLaunch);
  const [draft, setDraft] = useState(readDraft);
  const [saved, setSaved] = useState(draft);
  const [memory, setMemory] = useState("");
  const [appState, setAppState] = useState(AppState.currentState);
  const [foregrounds, setForegrounds] = useState(0);
  const [initialLink, setInitialLink] = useState("none");
  const [linkEvents, setLinkEvents] = useState(0);
  const [lastLink, setLastLink] = useState("none");

  useEffect(() => {
    let wasInBackground = false;
    const subscription = AppState.addEventListener("change", (next) => {
      setAppState(next);
      if (next === "background") wasInBackground = true;
      if (next !== "active" || !wasInBackground) return;
      wasInBackground = false;
      setForegrounds((count) => count + 1);
    });
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    let mounted = true;
    void Linking.getInitialURL().then((url) => {
      if (mounted && url !== null) setInitialLink(url);
    });
    const subscription = Linking.addEventListener("url", ({ url }) => {
      setLinkEvents((count) => count + 1);
      setLastLink(url);
    });
    return () => {
      mounted = false;
      subscription.remove();
    };
  }, []);

  const changeDraft = (text: string) => {
    setDraft(text);
    SecureStore.setItem(DRAFT_KEY, JSON.stringify(text));
    setSaved(readDraft());
  };

  const clearPersisted = async () => {
    await Promise.all([SecureStore.deleteItemAsync(LAUNCH_KEY), SecureStore.deleteItemAsync(DRAFT_KEY)]);
    setLaunches(storedLaunches());
    setDraft("");
    setSaved(readDraft());
    setForegrounds(0);
    setLinkEvents(0);
    setLastLink("none");
  };

  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <View style={lab.line}>
        <Status id="launch-count" value={launches} />
        <Status id="foreground-count" value={foregrounds} />
      </View>
      <View style={lab.line}>
        <Status id="app-state" value={appState} />
        <Status id="link-events" value={linkEvents} />
      </View>
      <Status id="draft-saved" value={saved} />
      <Status id="memory-value" value={memory} />
      <Status id="initial-link" value={initialLink} />
      <Status id="last-link" value={lastLink} />
      <TextInput
        testID="draft-input"
        accessibilityLabel="Saved draft"
        style={lab.input}
        placeholder="Draft kept across launches"
        autoCapitalize="none"
        autoCorrect={false}
        value={draft}
        onChangeText={changeDraft}
      />
      <TextInput
        testID="memory-input"
        accessibilityLabel="Memory note"
        style={lab.input}
        placeholder="Note kept in memory only"
        autoCapitalize="none"
        autoCorrect={false}
        value={memory}
        onChangeText={setMemory}
      />
      <Pressable
        testID="clear-persisted"
        accessibilityRole="button"
        style={[lab.button, lab.buttonDanger]}
        onPress={() => void clearPersisted()}
      >
        <Text style={lab.buttonText}>Clear persisted</Text>
      </Pressable>
    </ScrollView>
  );
}
