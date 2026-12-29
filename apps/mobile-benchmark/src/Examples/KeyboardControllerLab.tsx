import { useEffect, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import {
  KeyboardAwareScrollView,
  KeyboardEvents,
  KeyboardProvider,
  KeyboardStickyView,
  KeyboardToolbar,
} from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { lab } from "./labStyles";

const CASES = ["form", "toolbar", "sticky"] as const;
type Case = (typeof CASES)[number];

const FORM_FIELDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
const TOOLBAR_FIELDS = [1, 2, 3, 4] as const;

export default function KeyboardControllerLab() {
  const [current, setCurrent] = useState<Case>("form");

  return (
    <KeyboardProvider>
      <View style={lab.screen}>
        <View testID="case-tabs" accessibilityRole="tablist" style={lab.tabRow}>
          {CASES.map((name) => {
            const selected = current === name;
            return (
              <Pressable
                key={name}
                testID={`tab-${name}`}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                style={[lab.tab, selected && lab.tabSelected]}
                onPress={() => setCurrent(name)}
              >
                <Text style={[lab.tabText, selected && lab.tabTextSelected]}>{name}</Text>
              </Pressable>
            );
          })}
        </View>
        {current === "form" && <FormCase />}
        {current === "toolbar" && <ToolbarCase />}
        {current === "sticky" && <StickyCase />}
      </View>
    </KeyboardProvider>
  );
}

function useKeyboardShown() {
  const [shown, setShown] = useState(false);
  const [hides, setHides] = useState(0);

  useEffect(() => {
    const show = KeyboardEvents.addListener("keyboardDidShow", () => setShown(true));
    const hide = KeyboardEvents.addListener("keyboardDidHide", () => {
      setShown(false);
      setHides((count) => count + 1);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  return { shown, hides };
}

function FormCase() {
  const [values, setValues] = useState<Record<number, string>>({});
  const [filled, setFilled] = useState("not submitted");
  const [submits, setSubmits] = useState(0);

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="filled" style={lab.status}>
          filled: {filled}
        </Text>
        <Text testID="form-submits" style={lab.status}>
          form-submits: {submits}
        </Text>
      </View>
      <KeyboardAwareScrollView
        testID="form-scroll"
        bottomOffset={16}
        contentContainerStyle={lab.content}
        keyboardShouldPersistTaps="handled"
      >
        {FORM_FIELDS.map((field) => (
          <View key={field} style={styles.field}>
            <Text style={lab.hint}>Field {field}</Text>
            <TextInput
              testID={`form-field-${field}`}
              accessibilityLabel={`Field ${field}`}
              placeholder={`Value for field ${field}`}
              autoCapitalize="none"
              autoCorrect={false}
              style={lab.input}
              onChangeText={(text) => setValues((current) => ({ ...current, [field]: text }))}
            />
          </View>
        ))}
        <TouchableOpacity
          testID="form-submit"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => {
            const count = FORM_FIELDS.filter((field) => (values[field] ?? "") !== "").length;
            setFilled(`${count}/${FORM_FIELDS.length}`);
            setSubmits((total) => total + 1);
          }}
        >
          <Text style={lab.buttonText}>Submit form</Text>
        </TouchableOpacity>
      </KeyboardAwareScrollView>
    </View>
  );
}

function ToolbarCase() {
  const [focused, setFocused] = useState("none");
  const [focusChanges, setFocusChanges] = useState(0);
  const keyboard = useKeyboardShown();

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="focused" style={lab.status}>
          focused: {focused}
        </Text>
        <Text testID="focus-changes" style={lab.status}>
          focus-changes: {focusChanges}
        </Text>
        <Text testID="toolbar-keyboard" style={lab.status}>
          toolbar-keyboard: {keyboard.shown ? "shown" : "hidden"}
        </Text>
      </View>
      <KeyboardAwareScrollView
        bottomOffset={62}
        contentContainerStyle={lab.content}
        keyboardShouldPersistTaps="handled"
      >
        {TOOLBAR_FIELDS.map((field) => {
          const id = `field-${field}`;
          return (
            <View key={field} style={styles.field}>
              <Text style={lab.hint}>Toolbar field {field}</Text>
              <TextInput
                testID={`toolbar-field-${field}`}
                accessibilityLabel={`Toolbar field ${field}`}
                placeholder={`Value for toolbar field ${field}`}
                autoCapitalize="none"
                autoCorrect={false}
                style={lab.input}
                onFocus={() => {
                  setFocused(id);
                  setFocusChanges((count) => count + 1);
                }}
                onBlur={() => setFocused((now) => (now === id ? "none" : now))}
              />
            </View>
          );
        })}
      </KeyboardAwareScrollView>
      <KeyboardToolbar />
    </View>
  );
}

function StickyCase() {
  const insets = useSafeAreaInsets();
  const [messages, setMessages] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [emptySends, setEmptySends] = useState(0);
  const keyboard = useKeyboardShown();

  const send = () => {
    if (draft === "") {
      setEmptySends((count) => count + 1);
      return;
    }
    setMessages((sent) => [...sent, draft]);
    setDraft("");
  };

  return (
    <View style={styles.fill}>
      <View style={styles.statuses}>
        <Text testID="sticky-count" style={lab.status}>
          sticky-count: {messages.length}
        </Text>
        <Text testID="sticky-last" style={lab.status}>
          sticky-last: {messages[messages.length - 1] ?? "none"}
        </Text>
        <Text testID="sticky-empty-sends" style={lab.status}>
          sticky-empty-sends: {emptySends}
        </Text>
        <Text testID="sticky-keyboard" style={lab.status}>
          sticky-keyboard: {keyboard.shown ? "shown" : "hidden"}
        </Text>
        <Text testID="keyboard-hides" style={lab.status}>
          keyboard-hides: {keyboard.hides}
        </Text>
      </View>
      <ScrollView style={styles.fill} contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
        {messages.map((message, index) => (
          <Text key={index} testID={`sticky-message-${index + 1}`} style={lab.rowText}>
            {message}
          </Text>
        ))}
      </ScrollView>
      <KeyboardStickyView offset={{ closed: 0, opened: insets.bottom }}>
        <View style={[styles.composer, { paddingBottom: Math.max(insets.bottom, 8) }]}>
          <TextInput
            testID="sticky-input"
            accessibilityLabel="Sticky message"
            placeholder="Write a message"
            autoCapitalize="none"
            autoCorrect={false}
            style={[lab.input, styles.fill]}
            value={draft}
            onChangeText={setDraft}
          />
          <TouchableOpacity testID="sticky-send" accessibilityRole="button" style={lab.button} onPress={send}>
            <Text style={lab.buttonText}>Send</Text>
          </TouchableOpacity>
        </View>
      </KeyboardStickyView>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  statuses: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: 12,
    rowGap: 2,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  field: { gap: 4 },
  composer: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#d0d0d0",
    backgroundColor: "#fff",
  },
});
