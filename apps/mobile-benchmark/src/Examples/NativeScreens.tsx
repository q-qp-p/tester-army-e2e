import { useState } from "react";
import { Pressable, ScrollView, Text } from "react-native";

import { type NativeScreen, presentNativeScreen } from "../../modules/native-lab";
import { lab } from "./labStyles";

function NativeScreenLauncher({ screen }: { screen: NativeScreen }) {
  const [status, setStatus] = useState("idle");
  const [opens, setOpens] = useState(0);
  const [closedBy, setClosedBy] = useState("-");
  const [values, setValues] = useState<Record<string, string>>({});

  async function open() {
    setStatus("open");
    setOpens((count) => count + 1);
    try {
      const result = await presentNativeScreen(screen);
      setClosedBy(result.closedBy);
      setValues(result.values);
      setStatus("closed");
    } catch (error) {
      setStatus(`failed ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content}>
      <Text style={lab.hint}>
        The button opens a screen the app draws without React Native. What that screen reports when it
        closes is listed below.
      </Text>
      <Pressable testID="open-native" accessibilityRole="button" style={lab.button} onPress={open}>
        <Text style={lab.buttonText}>Open native screen</Text>
      </Pressable>
      <Text testID="native-status" style={lab.status}>{`native-status: ${status}`}</Text>
      <Text testID="native-opens" style={lab.status}>{`native-opens: ${opens}`}</Text>
      <Text testID="closed-by" style={lab.status}>{`closed-by: ${closedBy}`}</Text>
      {Object.entries(values).map(([key, value]) => (
        <Text key={key} testID={`value-${key}`} style={lab.status}>{`${key}: ${value}`}</Text>
      ))}
    </ScrollView>
  );
}

export function NativeSwiftUI() {
  return <NativeScreenLauncher screen="swiftui" />;
}

export function NativeUIKit() {
  return <NativeScreenLauncher screen="uikit" />;
}

export function NativeCompose() {
  return <NativeScreenLauncher screen="compose" />;
}

export function NativeViews() {
  return <NativeScreenLauncher screen="views" />;
}
