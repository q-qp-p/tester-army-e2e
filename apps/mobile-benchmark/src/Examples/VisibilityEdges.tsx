import { useState } from "react";
import { Pressable, type StyleProp, StyleSheet, Text, View, type ViewStyle } from "react-native";

import { lab } from "./labStyles";

const BOX = 80;
const CLIP_HEIGHT = 200;
const STAGE_HEIGHT = 320;
const COLUMNS = [8, 96, 184, 272] as const;
const TOP_ROW = 8;

function Box({
  name,
  label,
  style,
  onPress,
}: {
  name: string;
  label: string;
  style: StyleProp<ViewStyle>;
  onPress: (name: string) => void;
}) {
  return (
    <Pressable
      testID={`box-${name}`}
      accessibilityRole="button"
      style={[styles.box, style]}
      onPress={() => onPress(`box-${name}`)}
    >
      <Text style={styles.boxText}>{label}</Text>
    </Pressable>
  );
}

export default function VisibilityEdges() {
  const [pressed, setPressed] = useState("none");
  const [missed, setMissed] = useState(0);
  const [coverPresses, setCoverPresses] = useState(0);

  return (
    <View style={lab.screen}>
      <View style={styles.statuses}>
        <Text testID="pressed" style={lab.status}>
          pressed: {pressed}
        </Text>
        <Text testID="missed-taps" style={lab.status}>
          missed-taps: {missed}
        </Text>
        <Text testID="cover-presses" style={lab.status}>
          cover-presses: {coverPresses}
        </Text>
      </View>
      <View style={styles.stage}>
        <Pressable
          testID="miss-pad"
          accessibilityLabel="Miss pad"
          style={StyleSheet.absoluteFill}
          onPress={() => setMissed((count) => count + 1)}
        />
        <View testID="clip-frame" pointerEvents="box-none" style={styles.clip}>
          <Box name="full" label="full" style={{ left: COLUMNS[0], top: TOP_ROW }} onPress={setPressed} />
          <Box
            name="transparent"
            label="clear"
            style={{ left: COLUMNS[1], top: TOP_ROW, opacity: 0 }}
            onPress={setPressed}
          />
          <Box name="covered" label="under" style={{ left: COLUMNS[2], top: TOP_ROW }} onPress={setPressed} />
          <Pressable
            testID="cover"
            accessibilityRole="button"
            style={[styles.cover, { left: COLUMNS[2] - 4, top: TOP_ROW - 4 }]}
            onPress={() => setCoverPresses((count) => count + 1)}
          >
            <Text style={styles.boxText}>cover</Text>
          </Pressable>
          <Box name="zero" label="zero" style={[styles.zero, { left: COLUMNS[3], top: TOP_ROW }]} onPress={setPressed} />
          <Box name="none" label="none" style={[styles.none, { left: COLUMNS[3], top: TOP_ROW }]} onPress={setPressed} />
          <Box
            name="offscreen"
            label="off"
            style={[styles.offscreen, { left: COLUMNS[3], top: TOP_ROW }]}
            onPress={setPressed}
          />
          <Box
            name="three-quarters"
            label="3/4"
            style={{ left: COLUMNS[0], top: CLIP_HEIGHT - BOX * 0.75 }}
            onPress={setPressed}
          />
          <Box name="half" label="half" style={{ left: COLUMNS[1], top: CLIP_HEIGHT - BOX * 0.5 }} onPress={setPressed} />
          <Box
            name="quarter"
            label="1/4"
            style={{ left: COLUMNS[2], top: CLIP_HEIGHT - BOX * 0.25 }}
            onPress={setPressed}
          />
          <Box name="outside" label="outside" style={{ left: COLUMNS[3], top: CLIP_HEIGHT + 20 }} onPress={setPressed} />
        </View>
      </View>
      <Text style={[lab.hint, styles.hint]}>
        The white frame clips its boxes at the bottom edge. Everything around the boxes is the miss pad.
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  statuses: {
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: 12,
    rowGap: 2,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  stage: { height: STAGE_HEIGHT, backgroundColor: "#d1d5db" },
  clip: { height: CLIP_HEIGHT, overflow: "hidden", backgroundColor: "#fff" },
  box: {
    position: "absolute",
    width: BOX,
    height: BOX,
    borderRadius: 8,
    backgroundColor: "#2563eb",
    alignItems: "center",
    justifyContent: "center",
  },
  boxText: { fontSize: 13, fontWeight: "600", color: "#fff" },
  cover: {
    position: "absolute",
    width: BOX + 8,
    height: BOX + 8,
    borderRadius: 8,
    backgroundColor: "#1f2937",
    alignItems: "center",
    justifyContent: "center",
  },
  zero: { width: 0, height: 0, overflow: "hidden" },
  none: { display: "none" },
  offscreen: { transform: [{ translateX: -1000 }] },
  hint: { paddingHorizontal: 12, paddingTop: 8 },
});
