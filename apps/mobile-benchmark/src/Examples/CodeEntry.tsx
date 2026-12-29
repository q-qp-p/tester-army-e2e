import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";

import { lab } from "./labStyles";

const CASES = ["otp", "single", "pin", "keypad-field", "phone", "text"] as const;
type Case = (typeof CASES)[number];

const CODE = "428193";
const PIN = "2580";
const SUBMIT_DELAY_MS = 150;
const FORMAT_DELAY_MS = 120;
const POSITIONS = [1, 2, 3, 4, 5, 6] as const;
const EMPTY_DIGITS: readonly string[] = POSITIONS.map(() => "");
const KEY_ROWS = [
  ["1", "2", "3"],
  ["4", "5", "6"],
  ["7", "8", "9"],
] as const;
const LONG_TEXT = "abcdefghij".repeat(30);

export default function CodeEntry() {
  const [active, setActive] = useState<Case>("otp");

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
      {active === "otp" && <OtpCase />}
      {active === "single" && <SingleCase />}
      {active === "pin" && <PinCase />}
      {active === "keypad-field" && <KeypadFieldCase />}
      {active === "phone" && <PhoneCase />}
      {active === "text" && <TextCase />}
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

function codeStatus(verified: boolean, rejections: number): string {
  if (verified) return "verified";
  return rejections === 0 ? "idle" : `rejected ${rejections}`;
}

function useCodeCheck(code: string, reject: () => void) {
  const [verified, setVerified] = useState(false);
  const [rejections, setRejections] = useState(0);
  const [attempts, setAttempts] = useState(0);

  useEffect(() => {
    if (verified || code.length < CODE.length) return;
    const timer = setTimeout(() => {
      setAttempts((count) => count + 1);
      if (code === CODE) {
        setVerified(true);
        Keyboard.dismiss();
        return;
      }
      setRejections((count) => count + 1);
      reject();
    }, SUBMIT_DELAY_MS);
    return () => clearTimeout(timer);
  }, [code, verified, reject]);

  return { verified, attempts, status: codeStatus(verified, rejections) };
}

function OtpCase() {
  const [digits, setDigits] = useState(EMPTY_DIGITS);
  const inputs = useRef<(TextInput | null)[]>([]);
  const reject = useCallback(() => {
    setDigits(EMPTY_DIGITS);
    inputs.current[0]?.focus();
  }, []);
  const code = digits.join("");
  const { verified, attempts, status } = useCodeCheck(code, reject);

  const setDigit = (index: number, text: string) => {
    const digit = text.replace(/\D/g, "").slice(-1);
    setDigits((current) => current.map((value, at) => (at === index ? digit : value)));
    if (digit !== "") inputs.current[index + 1]?.focus();
  };

  const stepBack = (index: number, key: string) => {
    if (key !== "Backspace" || index === 0 || digits[index] !== "") return;
    setDigits((current) => current.map((value, at) => (at === index - 1 ? "" : value)));
    inputs.current[index - 1]?.focus();
  };

  return (
    <ScrollView contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <Status id="otp-status" value={status} />
      <Status id="otp-value" value={code} />
      <Status id="otp-attempts" value={attempts} />
      <Text style={lab.hint}>The sixth digit submits by itself. A wrong code clears the boxes.</Text>
      <View style={lab.line}>
        {POSITIONS.map((position, index) => (
          <TextInput
            key={position}
            ref={(input) => {
              inputs.current[index] = input;
            }}
            testID={`otp-${position}`}
            accessibilityLabel={`Digit ${position}`}
            style={[lab.input, styles.otpBox]}
            keyboardType="number-pad"
            maxLength={1}
            editable={!verified}
            value={digits[index]}
            onChangeText={(text) => setDigit(index, text)}
            onKeyPress={(event) => stepBack(index, event.nativeEvent.key)}
          />
        ))}
      </View>
    </ScrollView>
  );
}

function SingleCase() {
  const [code, setCode] = useState("");
  const reject = useCallback(() => setCode(""), []);
  const { verified, attempts, status } = useCodeCheck(code, reject);

  return (
    <ScrollView contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <Status id="code-status" value={status} />
      <Status id="code-value" value={code} />
      <Status id="code-attempts" value={attempts} />
      <Text style={lab.hint}>One field under six cells. The sixth digit submits by itself.</Text>
      <View style={styles.cells}>
        {POSITIONS.map((position, index) => (
          <View key={position} style={[styles.cell, index === code.length && styles.cellActive]}>
            <Text testID={`cell-${position}`} style={styles.cellText}>
              {code.charAt(index)}
            </Text>
          </View>
        ))}
        <TextInput
          testID="code-input"
          accessibilityLabel="Verification code"
          style={styles.cellInput}
          keyboardType="number-pad"
          textContentType="oneTimeCode"
          autoComplete="sms-otp"
          maxLength={CODE.length}
          caretHidden
          editable={!verified}
          value={code}
          onChangeText={(text) => setCode(text.replace(/\D/g, ""))}
        />
      </View>
    </ScrollView>
  );
}

type PinState = { entered: string; wrong: number; unlocked: boolean; presses: number };

const PIN_START: PinState = { entered: "", wrong: 0, unlocked: false, presses: 0 };

function pinReducer(state: PinState, key: string): PinState {
  const presses = state.presses + 1;
  if (state.unlocked) return { ...state, presses };
  if (key === "delete") return { ...state, presses, entered: state.entered.slice(0, -1) };
  const entered = state.entered + key;
  if (entered.length < PIN.length) return { ...state, presses, entered };
  if (entered === PIN) return { ...state, presses, entered, unlocked: true };
  return { ...state, presses, entered: "", wrong: state.wrong + 1 };
}

function pinStatus(state: PinState): string {
  if (state.unlocked) return "unlocked";
  return state.wrong === 0 ? "locked" : `wrong ${state.wrong}`;
}

function PinCase() {
  const [state, press] = useReducer(pinReducer, PIN_START);

  return (
    <View style={lab.content}>
      <Status id="pin-status" value={pinStatus(state)} />
      <View style={lab.line}>
        <Status id="pin-length" value={state.entered.length} />
        <Status id="pin-presses" value={state.presses} />
      </View>
      <View style={lab.line}>
        {PIN.split("").map((_digit, index) => (
          <View key={index} style={[styles.dot, index < state.entered.length && styles.dotFilled]} />
        ))}
      </View>
      <Keypad prefix="key" onKey={press} />
    </View>
  );
}

function nextAmount(current: string, key: string): string {
  if (key === "delete") return current.slice(0, -1);
  if (key !== "dot") return current + key;
  if (current.includes(".")) return current;
  return current === "" ? "0." : `${current}.`;
}

function KeypadFieldCase() {
  const [amount, setAmount] = useState("");
  const [keyboardShows, setKeyboardShows] = useState(0);

  useEffect(() => {
    const shown = Keyboard.addListener("keyboardDidShow", () => setKeyboardShows((count) => count + 1));
    return () => shown.remove();
  }, []);

  return (
    <View style={lab.content}>
      <View style={lab.line}>
        <Status id="amount" value={amount} />
        <Status id="keyboard-shows" value={keyboardShows} />
      </View>
      <TextInput
        testID="amount-input"
        accessibilityLabel="Amount"
        style={lab.input}
        placeholder="0.00"
        showSoftInputOnFocus={false}
        autoCorrect={false}
        value={amount}
        onChangeText={setAmount}
      />
      <Keypad prefix="amount-key" dot onKey={(key) => setAmount((current) => nextAmount(current, key))} />
    </View>
  );
}

function Keypad({ prefix, dot = false, onKey }: { prefix: string; dot?: boolean; onKey: (key: string) => void }) {
  return (
    <View style={styles.keypad}>
      {KEY_ROWS.map((row) => (
        <View key={row[0]} style={lab.line}>
          {row.map((digit) => (
            <PadKey key={digit} id={`${prefix}-${digit}`} label={digit} onPress={() => onKey(digit)} />
          ))}
        </View>
      ))}
      <View style={lab.line}>
        {dot ? <PadKey id={`${prefix}-dot`} label="." onPress={() => onKey("dot")} /> : <View style={styles.keyGap} />}
        <PadKey id={`${prefix}-0`} label="0" onPress={() => onKey("0")} />
        <PadKey id={`${prefix}-delete`} label="Delete" onPress={() => onKey("delete")} />
      </View>
    </View>
  );
}

function PadKey({ id, label, onPress }: { id: string; label: string; onPress: () => void }) {
  return (
    <Pressable testID={id} accessibilityRole="button" style={styles.key} onPress={onPress}>
      <Text style={styles.keyText}>{label}</Text>
    </Pressable>
  );
}

function formatPhone(text: string): string {
  const digits = text.replace(/\D/g, "").slice(0, 10);
  if (digits === "") return "";
  if (digits.length <= 3) return `(${digits}`;
  if (digits.length <= 6) return `(${digits.slice(0, 3)}) ${digits.slice(3)}`;
  return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
}

function PhoneCase() {
  const [phone, setPhone] = useState("");
  const [prefilled, setPrefilled] = useState("old value");
  const [timers] = useState(() => new Set<ReturnType<typeof setTimeout>>());

  useEffect(
    () => () => {
      for (const timer of timers) clearTimeout(timer);
    },
    [timers],
  );

  const changePhone = (text: string) => {
    setPhone(text);
    const timer = setTimeout(() => {
      timers.delete(timer);
      setPhone(formatPhone);
    }, FORMAT_DELAY_MS);
    timers.add(timer);
  };

  return (
    <ScrollView contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <Status id="phone-digits" value={phone.replace(/\D/g, "")} />
      <Status id="phone-value" value={phone} />
      <Status id="prefilled-echo" value={prefilled} />
      <TextInput
        testID="phone-input"
        accessibilityLabel="Phone number"
        style={lab.input}
        placeholder="(555) 123-4567"
        keyboardType="phone-pad"
        autoCorrect={false}
        value={phone}
        onChangeText={changePhone}
      />
      <TextInput
        testID="prefilled-input"
        accessibilityLabel="Prefilled field"
        style={lab.input}
        autoCapitalize="none"
        autoCorrect={false}
        value={prefilled}
        onChangeText={setPrefilled}
      />
    </ScrollView>
  );
}

function TextCase() {
  const [unicode, setUnicode] = useState("");
  const [longText, setLongText] = useState(LONG_TEXT);
  const [capped, setCapped] = useState("");
  const [caret, setCaret] = useState("hello world");

  return (
    <ScrollView contentContainerStyle={lab.content} keyboardShouldPersistTaps="handled">
      <Status id="unicode-echo" value={unicode} />
      <View style={lab.line}>
        <Status id="long-length" value={longText.length} />
        <Status id="max-value" value={capped} />
      </View>
      <Status id="caret-value" value={caret} />
      <View style={lab.line}>
        <TextInput
          testID="unicode-input"
          accessibilityLabel="Unicode field"
          style={[lab.input, styles.half]}
          placeholder="Any script"
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          value={unicode}
          onChangeText={setUnicode}
        />
        <TextInput
          testID="long-input"
          accessibilityLabel="Long field"
          style={[lab.input, styles.half]}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          value={longText}
          onChangeText={setLongText}
        />
      </View>
      <View style={lab.line}>
        <TextInput
          testID="max-input"
          accessibilityLabel="Five character field"
          style={[lab.input, styles.half]}
          placeholder="Five at most"
          maxLength={5}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          value={capped}
          onChangeText={setCapped}
        />
        <TextInput
          testID="caret-input"
          accessibilityLabel="Caret field"
          style={[lab.input, styles.half]}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          value={caret}
          onChangeText={setCaret}
        />
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  otpBox: {
    width: 44,
    paddingHorizontal: 0,
    textAlign: "center",
    fontSize: 20,
  },
  cells: {
    flexDirection: "row",
    alignSelf: "flex-start",
    gap: 8,
  },
  cell: {
    width: 44,
    height: 48,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 8,
  },
  cellActive: { borderColor: "#2563eb" },
  cellText: { fontSize: 20, fontWeight: "600" },
  cellInput: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    color: "transparent",
  },
  dot: {
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: "#1f2937",
  },
  dotFilled: { backgroundColor: "#1f2937" },
  keypad: { gap: 8 },
  key: {
    flex: 1,
    height: 52,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: 8,
    backgroundColor: "#eef0f3",
  },
  keyGap: { flex: 1 },
  keyText: { fontSize: 20, fontWeight: "600", color: "#1f2937" },
  half: { flex: 1 },
});
