import { createNativeStackNavigator, type NativeStackScreenProps } from "@react-navigation/native-stack";
import { useEffect, useRef, useState } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { lab } from "./labStyles";

const CASES = ["autofocus", "first-tap", "multiline", "chain", "enter-kinds", "composer"] as const;
type Case = (typeof CASES)[number];

const ENTER_KINDS = ["done", "go", "next", "search", "send", "default"] as const;
const CHAIN_START = { "first-name": "", "last-name": "", "email-field": "", "search-term": "" };
type ChainField = keyof typeof CHAIN_START;

type TrapScreens = { "Trap Root": undefined; "Trap Detail": undefined };

export default function KeyboardTraps() {
  const [active, setActive] = useState<Case>("autofocus");

  return (
    <View style={lab.screen}>
      <View testID="case-tabs" accessibilityRole="tablist" style={lab.tabRow}>
        {CASES.map((name) => (
          <Pressable
            key={name}
            testID={`tab-${name}`}
            accessibilityRole="tab"
            accessibilityState={{ selected: active === name }}
            style={[lab.tab, active === name && lab.tabSelected]}
            onPress={() => setActive(name)}
          >
            <Text style={[lab.tabText, active === name && lab.tabTextSelected]}>{name}</Text>
          </Pressable>
        ))}
      </View>
      {active === "autofocus" && <AutofocusCase />}
      {active === "first-tap" && <FirstTapCase />}
      {active === "multiline" && <MultilineCase />}
      {active === "chain" && <ChainCase />}
      {active === "enter-kinds" && <EnterKindsCase />}
      {active === "composer" && <ComposerCase />}
    </View>
  );
}

function Status({ id, value }: { id: string; value: string | number }) {
  return (
    <Text testID={id} style={lab.status}>
      {id}: {value}
    </Text>
  );
}

function LabButton({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  return (
    <Pressable testID={id} accessibilityRole="button" style={lab.button} onPress={onPress}>
      <Text style={lab.buttonText}>{label}</Text>
    </Pressable>
  );
}

function TrapRoot({ navigation }: NativeStackScreenProps<TrapScreens, "Trap Root">) {
  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <Status id="trap-screen" value="root" />
      <Text style={lab.hint}>The detail focuses its field as it opens.</Text>
      <LabButton id="open-detail" label="Open detail" onPress={() => navigation.navigate("Trap Detail")} />
    </ScrollView>
  );
}

function TrapDetail() {
  const [note, setNote] = useState("");

  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <Status id="trap-screen" value="detail" />
      <Status id="autofocus-value" value={note} />
      <TextInput
        testID="autofocus-field"
        accessibilityLabel="Detail note"
        style={lab.input}
        placeholder="Detail note"
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        value={note}
        onChangeText={setNote}
      />
    </ScrollView>
  );
}

const TrapStack = createNativeStackNavigator<TrapScreens>();

function AutofocusCase() {
  return (
    <TrapStack.Navigator>
      <TrapStack.Screen name="Trap Root" component={TrapRoot} />
      <TrapStack.Screen name="Trap Detail" component={TrapDetail} />
    </TrapStack.Navigator>
  );
}

function FirstTapCase() {
  const [note, setNote] = useState("");
  const [presses, setPresses] = useState(0);
  const [saved, setSaved] = useState("");

  const save = () => {
    setPresses((count) => count + 1);
    setSaved(note);
  };

  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content}>
      <Status id="save-presses" value={presses} />
      <Status id="saved-note" value={saved} />
      <TextInput
        testID="note-field"
        accessibilityLabel="Note"
        style={lab.input}
        placeholder="Note"
        autoCapitalize="none"
        autoCorrect={false}
        value={note}
        onChangeText={setNote}
      />
      <LabButton id="save-note" label="Save note" onPress={save} />
    </ScrollView>
  );
}

function MultilineCase() {
  const [story, setStory] = useState("");
  const [lines, setLines] = useState(0);
  const [submits, setSubmits] = useState(0);

  const submit = () => {
    setSubmits((count) => count + 1);
    setLines(story === "" ? 0 : story.split("\n").length);
  };

  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <View style={lab.line}>
        <Status id="story-lines" value={lines} />
        <Status id="story-submits" value={submits} />
      </View>
      <TextInput
        testID="story-field"
        accessibilityLabel="Story"
        style={[lab.input, styles.story]}
        placeholder="Story"
        multiline
        textAlignVertical="top"
        autoCapitalize="none"
        autoCorrect={false}
        value={story}
        onChangeText={setStory}
      />
      <LabButton id="submit-story" label="Submit story" onPress={submit} />
    </ScrollView>
  );
}

function ChainCase() {
  const [values, setValues] = useState(CHAIN_START);
  const [focused, setFocused] = useState<ChainField | "none">("none");
  const [status, setStatus] = useState("idle");
  const inputs = useRef<Partial<Record<ChainField, TextInput | null>>>({});

  const bind = (id: ChainField) => ({
    ref: (input: TextInput | null) => {
      inputs.current[id] = input;
    },
    testID: id,
    value: values[id],
    autoCapitalize: "none" as const,
    autoCorrect: false,
    onChangeText: (text: string) => setValues((current) => ({ ...current, [id]: text })),
    onFocus: () => setFocused(id),
    onBlur: () => setFocused((current) => (current === id ? "none" : current)),
  });

  const moveTo = (id: ChainField) => () => inputs.current[id]?.focus();

  const submit = () => {
    setStatus(
      `submitted ${values["first-name"]} ${values["last-name"]} ${values["email-field"]} ${values["search-term"]}`,
    );
  };

  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <Status id="focused-field" value={focused} />
      <Status id="chain-status" value={status} />
      <View style={lab.line}>
        <TextInput
          {...bind("first-name")}
          accessibilityLabel="First name"
          style={[lab.input, styles.grow]}
          placeholder="First name"
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={moveTo("last-name")}
        />
        <TextInput
          {...bind("last-name")}
          accessibilityLabel="Last name"
          style={[lab.input, styles.grow]}
          placeholder="Last name"
          returnKeyType="next"
          submitBehavior="submit"
          onSubmitEditing={moveTo("email-field")}
        />
      </View>
      <TextInput
        {...bind("email-field")}
        accessibilityLabel="Email"
        style={lab.input}
        placeholder="Email"
        keyboardType="email-address"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={moveTo("search-term")}
      />
      <TextInput
        {...bind("search-term")}
        accessibilityLabel="Search term"
        style={lab.input}
        placeholder="Search term"
        returnKeyType="search"
        onSubmitEditing={submit}
      />
    </ScrollView>
  );
}

function EnterKindsCase() {
  const [pressed, setPressed] = useState("none");
  const [submits, setSubmits] = useState(0);
  const [story, setStory] = useState("");

  const submit = (kind: string) => {
    setPressed(kind);
    setSubmits((count) => count + 1);
  };

  return (
    <ScrollView style={lab.screen} contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <View style={lab.line}>
        <Status id="enter-pressed" value={pressed} />
        <Status id="enter-submits" value={submits} />
      </View>
      <Status id="newline-count" value={story.split("\n").length - 1} />
      <View style={styles.grid}>
        {ENTER_KINDS.map((kind) => (
          <TextInput
            key={kind}
            testID={`enter-${kind}`}
            accessibilityLabel={`Enter ${kind}`}
            style={[lab.input, styles.third]}
            placeholder={kind}
            returnKeyType={kind}
            autoCapitalize="none"
            autoCorrect={false}
            onSubmitEditing={() => submit(kind)}
          />
        ))}
      </View>
      <TextInput
        testID="enter-multiline"
        accessibilityLabel="Enter multiline"
        style={[lab.input, styles.lines]}
        placeholder="multiline"
        multiline
        textAlignVertical="top"
        autoCapitalize="none"
        autoCorrect={false}
        value={story}
        onChangeText={setStory}
        onSubmitEditing={() => submit("multiline")}
      />
    </ScrollView>
  );
}

function ComposerCase() {
  const insets = useSafeAreaInsets();
  const frame = useRef<View>(null);
  const list = useRef<ScrollView>(null);
  const [top, setTop] = useState(0);
  const [messages, setMessages] = useState<readonly string[]>([]);
  const [draft, setDraft] = useState("");
  const [emptySends, setEmptySends] = useState(0);
  const [keyboardShown, setKeyboardShown] = useState(() => Keyboard.isVisible());

  useEffect(() => {
    const shown = Keyboard.addListener("keyboardDidShow", () => setKeyboardShown(true));
    const hidden = Keyboard.addListener("keyboardDidHide", () => setKeyboardShown(false));
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, []);

  const send = () => {
    const text = draft.trim();
    if (text === "") {
      setEmptySends((count) => count + 1);
      return;
    }
    setMessages((current) => [...current, text]);
    setDraft("");
  };

  return (
    <View
      ref={frame}
      style={lab.screen}
      onLayout={() => frame.current?.measureInWindow((_x, y) => setTop(y))}
    >
      <KeyboardAvoidingView style={lab.screen} behavior="padding" keyboardVerticalOffset={top}>
        <View style={styles.statusBlock}>
          <View style={lab.line}>
            <Status id="message-count" value={messages.length} />
            <Status id="empty-sends" value={emptySends} />
          </View>
          <Status id="last-message" value={messages[messages.length - 1] ?? "none"} />
          <Status id="composer-keyboard" value={keyboardShown ? "shown" : "hidden"} />
        </View>
        <ScrollView
          ref={list}
          style={lab.screen}
          contentContainerStyle={lab.content}
          keyboardShouldPersistTaps="handled"
          onContentSizeChange={() => list.current?.scrollToEnd({ animated: false })}
        >
          {messages.map((message, index) => (
            <Text key={index} testID={`message-${index + 1}`} style={lab.rowText}>
              {message}
            </Text>
          ))}
        </ScrollView>
        <View style={[styles.composer, { paddingBottom: Math.max(insets.bottom, 8) }]}>
          <TextInput
            testID="composer-input"
            accessibilityLabel="Message"
            style={[lab.input, styles.grow]}
            placeholder="Message"
            autoCapitalize="none"
            autoCorrect={false}
            value={draft}
            onChangeText={setDraft}
          />
          <LabButton id="composer-send" label="Send" onPress={send} />
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  story: {
    height: 360,
    paddingVertical: 10,
  },
  lines: {
    height: 56,
    paddingVertical: 8,
  },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  third: {
    flexBasis: "30%",
    flexGrow: 1,
  },
  grow: { flex: 1 },
  statusBlock: {
    paddingHorizontal: 12,
    paddingTop: 8,
    gap: 4,
  },
  composer: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 12,
    paddingTop: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: "#d0d0d0",
  },
});
