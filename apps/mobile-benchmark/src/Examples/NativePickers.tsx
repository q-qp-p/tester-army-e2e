import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import Slider from "@react-native-community/slider";
import { Picker } from "@react-native-picker/picker";
import SegmentedControl from "@react-native-segmented-control/segmented-control";
import { useState } from "react";
import { Platform, Pressable, StyleSheet, Switch, Text, TouchableOpacity, View } from "react-native";

import { lab } from "./labStyles";

const CASES = ["date", "time", "select", "range"] as const;
type Case = (typeof CASES)[number];

type Mode = "date" | "time";
type IosDisplay = "compact" | "inline" | "spinner";
type AndroidDisplay = "default" | "spinner";

const IOS_DISPLAYS = ["compact", "inline", "spinner"] as const;
const ANDROID_DISPLAYS = ["default", "spinner"] as const;
const START = new Date(2026, 0, 15, 9, 0);
const PLANETS = ["Mercury", "Venus", "Earth", "Mars", "Jupiter", "Saturn", "Uranus", "Neptune"] as const;
const SIZES = ["Low", "Mid", "High"];

const pad = (value: number) => String(value).padStart(2, "0");

function format(mode: Mode, value: Date) {
  return mode === "date"
    ? `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
    : `${pad(value.getHours())}:${pad(value.getMinutes())}`;
}

export default function NativePickers() {
  const [active, setActive] = useState<Case>("date");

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
      {active === "date" && <DateTimeCase mode="date" />}
      {active === "time" && <DateTimeCase mode="time" />}
      {active === "select" && <SelectCase />}
      {active === "range" && <RangeCase />}
    </View>
  );
}

function BehindPad({ strip, onPress }: { strip?: boolean; onPress: () => void }) {
  return (
    <Pressable
      testID="behind-pad"
      accessibilityLabel="Behind pad"
      style={strip ? styles.behindStrip : styles.behindPad}
      onPressIn={onPress}
    >
      <Text style={lab.hint}>Behind pad</Text>
    </Pressable>
  );
}

function DateTimeCase({ mode }: { mode: Mode }) {
  const [value, setValue] = useState(START);
  const [changes, setChanges] = useState(0);
  const [dismissals, setDismissals] = useState(0);
  const [behind, setBehind] = useState(0);
  const [display, setDisplay] = useState<IosDisplay>("compact");

  const change = (next: Date) => {
    setValue(next);
    setChanges((count) => count + 1);
  };

  const open = (androidDisplay: AndroidDisplay) =>
    DateTimePickerAndroid.open({
      value,
      mode,
      display: androidDisplay,
      is24Hour: true,
      onValueChange: (_event, next) => change(next),
      onDismiss: () => setDismissals((count) => count + 1),
    });

  return (
    <View style={styles.fill}>
      <View style={lab.content}>
        <Text style={lab.hint}>
          The {mode} picker is drawn by the system, on iOS in place or in a popover, on Android in a
          dialog.
        </Text>
        <Text testID={mode} style={lab.status}>
          {mode}: {format(mode, value)}
        </Text>
        <Text testID={`${mode}-changes`} style={lab.status}>
          {mode}-changes: {changes}
        </Text>
        <Text testID={`${mode}-dismissals`} style={lab.status}>
          {mode}-dismissals: {dismissals}
        </Text>
        <Text testID="behind-presses" style={lab.status}>
          behind-presses: {behind}
        </Text>
        {Platform.OS === "ios" ? (
          <>
            <View style={lab.line}>
              {IOS_DISPLAYS.map((name) => (
                <TouchableOpacity
                  key={name}
                  testID={`display-${name}`}
                  accessibilityRole="button"
                  accessibilityState={{ selected: display === name }}
                  style={[lab.button, display !== name && lab.buttonMuted]}
                  onPress={() => setDisplay(name)}
                >
                  <Text style={lab.buttonText}>{name}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <View style={styles.pickerRow}>
              <DateTimePicker
                key={display}
                testID={`${mode}-picker`}
                value={value}
                mode={mode}
                display={display}
                onValueChange={(_event, next) => change(next)}
              />
            </View>
          </>
        ) : (
          <View style={lab.line}>
            {ANDROID_DISPLAYS.map((name) => (
              <TouchableOpacity
                key={name}
                testID={`open-${mode}-${name}`}
                accessibilityRole="button"
                style={lab.button}
                onPress={() => open(name)}
              >
                <Text style={lab.buttonText}>Open {name}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}
      </View>
      <BehindPad onPress={() => setBehind((count) => count + 1)} />
    </View>
  );
}

function PlanetPicker({
  testID,
  mode,
  selected,
  onChange,
}: {
  testID: string;
  mode?: "dialog" | "dropdown";
  selected: string;
  onChange: (planet: string) => void;
}) {
  return (
    <Picker
      testID={testID}
      mode={mode}
      prompt="Choose a planet"
      selectedValue={selected}
      onValueChange={(planet) => onChange(planet)}
    >
      {PLANETS.map((planet) => (
        <Picker.Item key={planet} label={planet} value={planet.toLowerCase()} />
      ))}
    </Picker>
  );
}

function SelectCase() {
  const [wheel, setWheel] = useState("earth");
  const [dialog, setDialog] = useState("earth");
  const [dropdown, setDropdown] = useState("earth");
  const [changes, setChanges] = useState(0);
  const [behind, setBehind] = useState(0);

  const counted = (set: (planet: string) => void) => (planet: string) => {
    set(planet);
    setChanges((count) => count + 1);
  };

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>
        Eight options: a wheel on iOS, a dialog and a dropdown on Android. Earth is selected.
      </Text>
      <Text testID="select-changes" style={lab.status}>
        select-changes: {changes}
      </Text>
      <Text testID="behind-presses" style={lab.status}>
        behind-presses: {behind}
      </Text>
      <BehindPad strip onPress={() => setBehind((count) => count + 1)} />
      {Platform.OS === "ios" ? (
        <>
          <Text testID="wheel-planet" style={lab.status}>
            wheel-planet: {wheel}
          </Text>
          <PlanetPicker testID="planet-wheel" selected={wheel} onChange={counted(setWheel)} />
        </>
      ) : (
        <>
          <Text testID="dialog-planet" style={lab.status}>
            dialog-planet: {dialog}
          </Text>
          <View style={styles.pickerFrame}>
            <PlanetPicker
              testID="planet-dialog"
              mode="dialog"
              selected={dialog}
              onChange={counted(setDialog)}
            />
          </View>
          <Text testID="dropdown-planet" style={lab.status}>
            dropdown-planet: {dropdown}
          </Text>
          <View style={styles.pickerFrame}>
            <PlanetPicker
              testID="planet-dropdown"
              mode="dropdown"
              selected={dropdown}
              onChange={counted(setDropdown)}
            />
          </View>
        </>
      )}
    </View>
  );
}

function RangeCase() {
  const [level, setLevel] = useState(50);
  const [slides, setSlides] = useState(0);
  const [size, setSize] = useState(1);
  const [sizeChanges, setSizeChanges] = useState(0);
  const [alerts, setAlerts] = useState(false);
  const [alertToggles, setAlertToggles] = useState(0);

  return (
    <View style={lab.content}>
      <Text style={lab.hint}>A slider from 0 to 100 in steps of 5, three segments, and a switch.</Text>
      <Text testID="level" style={lab.status}>
        level: {level}
      </Text>
      <Text testID="slides" style={lab.status}>
        slides: {slides}
      </Text>
      <Slider
        testID="level-slider"
        minimumValue={0}
        maximumValue={100}
        step={5}
        value={50}
        tapToSeek
        onValueChange={setLevel}
        onSlidingComplete={() => setSlides((count) => count + 1)}
      />
      <Text testID="size" style={lab.status}>
        size: {SIZES[size]?.toLowerCase()}
      </Text>
      <Text testID="size-changes" style={lab.status}>
        size-changes: {sizeChanges}
      </Text>
      <SegmentedControl
        testID="size-segments"
        values={SIZES}
        selectedIndex={size}
        onChange={(event) => {
          setSize(event.nativeEvent.selectedSegmentIndex);
          setSizeChanges((count) => count + 1);
        }}
      />
      <Text testID="alerts" style={lab.status}>
        alerts: {alerts ? "on" : "off"}
      </Text>
      <Text testID="alert-toggles" style={lab.status}>
        alert-toggles: {alertToggles}
      </Text>
      <View style={lab.line}>
        <Text style={lab.rowText}>Alerts</Text>
        <Switch
          testID="alerts-switch"
          accessibilityLabel="Alerts"
          value={alerts}
          onValueChange={(next) => {
            setAlerts(next);
            setAlertToggles((count) => count + 1);
          }}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  behindPad: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#f3f4f6",
  },
  behindStrip: {
    height: 72,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#f3f4f6",
  },
  pickerRow: {
    alignItems: "flex-start",
  },
  pickerFrame: {
    borderWidth: 1,
    borderColor: "#9ca3af",
    borderRadius: 8,
  },
});
