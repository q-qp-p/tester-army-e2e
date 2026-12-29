import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  Pressable,
  Text,
  TextInput,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from "react-native";
import Reanimated, { useAnimatedStyle } from "react-native-reanimated";

import {
  CaseArea,
  FrameBounce,
  Status,
  useAnimatedLoop,
  useBounce,
  useCount,
  useFrameCount,
  usePressList,
  useTicks,
  useUiBounce,
} from "./animationLoops/loops";
import {
  BANNER_HEIGHT,
  DOT_SIZE,
  GLIDER_WIDTH,
  LANE_TRAVEL,
  styles,
  TRACK_LENGTH,
} from "./animationLoops/styles";
import { lab } from "./labStyles";

const CASES = ["busy", "glider", "breathing", "carousel", "live", "scroll", "overlay"] as const;
type Case = (typeof CASES)[number];

const GLIDE_TRAVEL = TRACK_LENGTH - GLIDER_WIDTH;
const BREATH_ROWS = ["Archive", "Mute", "Confirm", "Report", "Block"] as const;
const SLIDES = [1, 2, 3, 4, 5] as const;
const SLIDE_DWELL_MS = 2500;
const SLIDE_MOVE_MS = 300;
const NAMES = ["ada", "ben", "cy", "dana", "eli", "fay"] as const;
const NEXT_SLOT = [1, 4, 0, 2, 5, 3] as const;
const RESORT_MS = 900;
const REMOUNT_ROWS = [1, 2, 3, 4] as const;
const REMOUNT_MS = 400;
const SCROLL_ROWS = Array.from({ length: 60 }, (_, index) => index + 1);
const BEAT_MS = 300;
const PULSE_MS = 600;
const COVER_ON_MS = 1200;
const COVER_OFF_MS = 1800;

export default function AnimationLoops() {
  const [active, setActive] = useState<Case>("busy");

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
      {active === "busy" && <BusyCase />}
      {active === "glider" && <GliderCase />}
      {active === "breathing" && <BreathingCase />}
      {active === "carousel" && <CarouselCase />}
      {active === "live" && <LiveCase />}
      {active === "scroll" && <ScrollCase />}
      {active === "overlay" && <OverlayCase />}
    </View>
  );
}

function BusyCase() {
  const [motion, setMotion] = useState(true);
  const [presses, bumpPresses] = useCount();
  const [misses, bumpMisses] = useCount();
  const [echo, setEcho] = useState("");

  return (
    <CaseArea onMiss={bumpMisses}>
      <View style={lab.content}>
        <View style={styles.loops}>{motion && <BusyLoops />}</View>
        <Status id="motion" value={motion ? "on" : "off"} />
        <Status id="busy-presses" value={presses} />
        <Status id="busy-echo" value={echo} />
        <Status id="backdrop-presses" value={misses} />
        <TouchableOpacity
          testID="busy-button"
          accessibilityRole="button"
          style={lab.button}
          onPress={bumpPresses}
        >
          <Text style={lab.buttonText}>Count a press</Text>
        </TouchableOpacity>
        <TextInput
          testID="busy-input"
          placeholder="Type while everything loops"
          autoCapitalize="none"
          autoCorrect={false}
          style={lab.input}
          onChangeText={setEcho}
        />
        <TouchableOpacity
          testID="motion-toggle"
          accessibilityRole="button"
          style={[lab.button, lab.buttonMuted]}
          onPress={() => setMotion((on) => !on)}
        >
          <Text style={lab.buttonText}>Toggle motion</Text>
        </TouchableOpacity>
      </View>
    </CaseArea>
  );
}

function FrameText() {
  return <Status id="frame" value={useFrameCount()} />;
}

function BusyLoops() {
  const nativeOffset = useBounce(0, LANE_TRAVEL);
  const uiOffset = useUiBounce(LANE_TRAVEL);
  const uiStyle = useAnimatedStyle(() => ({ transform: [{ translateX: uiOffset.value }] }));

  return (
    <>
      <View style={lab.line}>
        <ActivityIndicator testID="platform-spinner" />
        <FrameText />
      </View>
      <View style={styles.lane}>
        <Animated.View
          testID="native-loop"
          accessible
          accessibilityLabel="Native driver loop"
          style={[styles.dot, { transform: [{ translateX: nativeOffset }] }]}
        />
      </View>
      <View style={styles.lane}>
        <Reanimated.View
          testID="ui-loop"
          accessible
          accessibilityLabel="UI thread loop"
          style={[styles.dot, uiStyle]}
        />
      </View>
      <View style={styles.lane}>
        <FrameBounce
          testID="js-loop"
          accessible
          accessibilityLabel="JavaScript loop"
          property="width"
          from={DOT_SIZE}
          to={DOT_SIZE + LANE_TRAVEL}
          style={styles.dot}
        />
      </View>
    </>
  );
}

function GliderCase() {
  const [transformPresses, bumpTransform] = useCount();
  const [layoutPresses, bumpLayout] = useCount();
  const [trackPresses, bumpTrack] = useCount();
  const [misses, bumpMisses] = useCount();
  const offset = useUiBounce(GLIDE_TRAVEL);
  const transformStyle = useAnimatedStyle(() => ({ transform: [{ translateX: offset.value }] }));

  return (
    <CaseArea onMiss={bumpMisses}>
      <View style={lab.content}>
        <Status id="transform-presses" value={transformPresses} />
        <Status id="layout-presses" value={layoutPresses} />
        <Status id="track-presses" value={trackPresses} />
        <Status id="backdrop-presses" value={misses} />
        <Pressable accessible={false} style={styles.track} onPressIn={bumpTrack}>
          <Reanimated.View style={[styles.glider, transformStyle]}>
            <TouchableOpacity
              testID="glide-transform"
              accessibilityRole="button"
              style={[lab.button, styles.gliderButton]}
              onPress={bumpTransform}
            >
              <Text style={lab.buttonText}>Slide</Text>
            </TouchableOpacity>
          </Reanimated.View>
        </Pressable>
        <Pressable accessible={false} style={styles.track} onPressIn={bumpTrack}>
          <FrameBounce property="left" from={0} to={GLIDE_TRAVEL} style={styles.glider}>
            <TouchableOpacity
              testID="glide-layout"
              accessibilityRole="button"
              style={[lab.button, styles.gliderButton]}
              onPress={bumpLayout}
            >
              <Text style={lab.buttonText}>Shift</Text>
            </TouchableOpacity>
          </FrameBounce>
        </Pressable>
      </View>
    </CaseArea>
  );
}

function BreathingCase() {
  const [confirmPresses, bumpConfirm] = useCount();
  const [otherPresses, bumpOther] = useCount();
  const [misses, bumpMisses] = useCount();
  const [echo, setEcho] = useState("");
  const [alertResult, setAlertResult] = useState("none");
  const height = useUiBounce(BANNER_HEIGHT);
  const bannerStyle = useAnimatedStyle(() => ({ height: height.value }));

  const ask = () =>
    Alert.alert("Leave the queue?", "The rows behind this alert keep moving.", [
      { text: "Cancel", style: "cancel", onPress: () => setAlertResult("cancelled") },
      { text: "OK", onPress: () => setAlertResult("accepted") },
    ]);

  return (
    <CaseArea onMiss={bumpMisses}>
      <View style={lab.content}>
        <View style={lab.line}>
          <Status id="confirm-presses" value={confirmPresses} />
          <Status id="other-presses" value={otherPresses} />
        </View>
        <View style={lab.line}>
          <Status id="backdrop-presses" value={misses} />
          <Status id="alert-result" value={alertResult} />
        </View>
        <Status id="breath-echo" value={echo} />
        <TouchableOpacity testID="open-alert" accessibilityRole="button" style={lab.button} onPress={ask}>
          <Text style={lab.buttonText}>Leave the queue</Text>
        </TouchableOpacity>
        <Reanimated.View style={[styles.banner, bannerStyle]}>
          <Text style={lab.heading}>Two people are ahead of you</Text>
        </Reanimated.View>
        <TextInput
          testID="breath-input"
          placeholder="Type while the field moves"
          autoCapitalize="none"
          autoCorrect={false}
          style={lab.input}
          onChangeText={setEcho}
        />
      </View>
      <View>
        {BREATH_ROWS.map((row) => (
          <TouchableOpacity
            key={row}
            testID={`breath-row-${row.toLowerCase()}`}
            accessibilityRole="button"
            style={styles.slimRow}
            onPress={row === "Confirm" ? bumpConfirm : bumpOther}
          >
            <Text style={lab.rowText}>{row}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </CaseArea>
  );
}

function carouselOffsets(width: number) {
  const hold = SLIDE_DWELL_MS / (SLIDE_DWELL_MS + SLIDE_MOVE_MS);
  return {
    inputRange: [...SLIDES.flatMap((_, index) => [index, index + hold]), SLIDES.length].map(
      (at) => at / SLIDES.length,
    ),
    outputRange: [...SLIDES.flatMap((_, index) => [-index * width, -index * width]), 0],
  };
}

function CarouselCase() {
  const { width } = useWindowDimensions();
  const [opened, recordOpened] = usePressList();
  const [misses, bumpMisses] = useCount();
  const turn = useAnimatedLoop(SLIDES.length * (SLIDE_DWELL_MS + SLIDE_MOVE_MS));
  const position = useMemo(() => turn.interpolate(carouselOffsets(width)), [turn, width]);

  return (
    <CaseArea onMiss={bumpMisses}>
      <View style={lab.content}>
        <Status id="opened" value={opened} />
        <Status id="backdrop-presses" value={misses} />
      </View>
      <View style={styles.carousel}>
        <Animated.View
          style={[styles.strip, { width: width * SLIDES.length, transform: [{ translateX: position }] }]}
        >
          {SLIDES.map((slide) => (
            <View key={slide} style={[styles.slide, { width }]}>
              <Text style={lab.heading}>Offer {slide} of {SLIDES.length}</Text>
              <TouchableOpacity
                testID={`open-offer-${slide}`}
                accessibilityRole="button"
                style={lab.button}
                onPress={() => recordOpened(slide)}
              >
                <Text style={lab.buttonText}>Open offer {slide}</Text>
              </TouchableOpacity>
            </View>
          ))}
        </Animated.View>
      </View>
    </CaseArea>
  );
}

function resort(order: readonly string[]) {
  const next = [...order];
  order.forEach((name, slot) => {
    next[NEXT_SLOT[slot]] = name;
  });
  return next;
}

function LiveCase() {
  const [order, setOrder] = useState<readonly string[]>(NAMES);
  const [followed, recordFollowed] = usePressList();
  const [remountPressed, recordRemount] = usePressList();
  const [misses, bumpMisses] = useCount();
  const generation = useTicks(REMOUNT_MS);

  useEffect(() => {
    const timer = setInterval(() => setOrder(resort), RESORT_MS);
    return () => clearInterval(timer);
  }, []);

  return (
    <CaseArea onMiss={bumpMisses}>
      <View style={lab.content}>
        <Status id="followed" value={followed} />
        <Status id="remount-pressed" value={remountPressed} />
        <Status id="backdrop-presses" value={misses} />
      </View>
      {order.map((name, slot) => (
        <View key={name} testID={`live-row-${name}`} style={styles.liveRow}>
          <Text style={lab.rowText}>
            {slot + 1}. {name}
          </Text>
          <TouchableOpacity
            testID={`follow-${name}`}
            accessibilityRole="button"
            accessibilityLabel={`Follow ${name}`}
            style={styles.follow}
            onPress={() => recordFollowed(name)}
          >
            <Text style={lab.buttonText}>Follow</Text>
          </TouchableOpacity>
        </View>
      ))}
      {REMOUNT_ROWS.map((row) => (
        <Pressable key={row} accessible={false} style={styles.slimRow} onPressIn={() => recordRemount(row)}>
          <View
            key={generation}
            pointerEvents="none"
            accessible
            testID={`remount-row-${row}`}
            accessibilityRole="button"
            style={styles.remount}
          >
            <Text style={lab.rowText}>Remount row {row}</Text>
            <Text style={lab.hint}>mount {generation}</Text>
          </View>
        </Pressable>
      ))}
    </CaseArea>
  );
}

function ScrollCase() {
  const [pressed, recordPressed] = usePressList();
  const [misses, bumpMisses] = useCount();
  const beat = useTicks(BEAT_MS);
  const scale = useBounce(0.5, 1.2, PULSE_MS);

  return (
    <CaseArea onMiss={bumpMisses}>
      <View style={lab.content}>
        <Status id="scroll-pressed" value={pressed} />
        <Status id="backdrop-presses" value={misses} />
      </View>
      <FlatList
        testID="pulse-list"
        style={styles.list}
        data={SCROLL_ROWS}
        extraData={beat}
        keyExtractor={(row) => String(row)}
        renderItem={({ item }) => (
          <TouchableOpacity
            testID={`scroll-row-${item}`}
            accessibilityRole="button"
            style={lab.row}
            onPress={() => recordPressed(item)}
          >
            <View style={lab.line}>
              <Animated.View style={[styles.pulse, { transform: [{ scale }] }]} />
              <Text style={lab.rowText}>Scroll row {item}</Text>
              <Text style={lab.hint}>beat {beat}</Text>
            </View>
          </TouchableOpacity>
        )}
        ListFooterComponent={
          <Text testID="end-marker" style={styles.endMarker}>
            End of the list
          </Text>
        }
      />
    </CaseArea>
  );
}

function OverlayCase() {
  const [covered, setCovered] = useState(false);
  const [underPresses, bumpUnder] = useCount();
  const [coverPresses, bumpCover] = useCount();
  const [misses, bumpMisses] = useCount();

  useEffect(() => {
    const timer = setTimeout(() => setCovered((on) => !on), covered ? COVER_ON_MS : COVER_OFF_MS);
    return () => clearTimeout(timer);
  }, [covered]);

  return (
    <CaseArea onMiss={bumpMisses}>
      <View style={lab.content}>
        <Status id="under-presses" value={underPresses} />
        <Status id="cover-presses" value={coverPresses} />
        <Status id="backdrop-presses" value={misses} />
      </View>
      <View style={styles.coverArea}>
        <View style={lab.content}>
          <TouchableOpacity
            testID="under-cover"
            accessibilityRole="button"
            style={lab.button}
            onPress={bumpUnder}
          >
            <Text style={lab.buttonText}>Save draft</Text>
          </TouchableOpacity>
        </View>
        {covered && (
          <Pressable
            testID="sync-cover"
            accessibilityLabel="Syncing"
            style={styles.cover}
            onPressIn={bumpCover}
          >
            <ActivityIndicator />
            <Text style={lab.heading}>Syncing</Text>
          </Pressable>
        )}
      </View>
    </CaseArea>
  );
}
