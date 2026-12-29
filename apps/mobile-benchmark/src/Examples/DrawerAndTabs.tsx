import { createNativeBottomTabNavigator } from "@react-navigation/bottom-tabs/unstable";
import {
  createDrawerNavigator,
  type DrawerContentComponentProps,
  DrawerContentScrollView,
  DrawerItemList,
  type DrawerNavigationProp,
  useDrawerStatus,
} from "@react-navigation/drawer";
import { createMaterialTopTabNavigator, MaterialTopTabBar } from "@react-navigation/material-top-tabs";
import { type ParamListBase, useIsFocused, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from "react";
import { FlatList, StyleSheet, Text, TouchableOpacity, View } from "react-native";

import { lab } from "./labStyles";

const SECTIONS = ["News", "Sport", "Music", "Films", "Books", "Games", "Travel", "Food"] as const;
const SECTION_TAB_WIDTH = 110;
const DRAWER_EDGE_WIDTH = 64;
const FEED_ROWS = Array.from({ length: 60 }, (_, index) => index + 1);

type DrawerRoutes = { Inbox: undefined; Sections: undefined; Shop: undefined };

type Counters = { contentPresses: number; drawerOpens: number };

const CountersContext = createContext<[Counters, Dispatch<SetStateAction<Counters>>]>([
  { contentPresses: 0, drawerOpens: 0 },
  () => {},
]);

const Drawer = createDrawerNavigator<DrawerRoutes>();
const TopTabs = createMaterialTopTabNavigator();
const BottomTabs = createNativeBottomTabNavigator();

function useNoBackSwipeAtTheDrawerEdge() {
  const stack = useNavigation<NativeStackNavigationProp<ParamListBase>>();

  useLayoutEffect(() => {
    stack.setOptions({ gestureEnabled: false });
  }, [stack]);
}

export default function DrawerAndTabs() {
  const counters = useState<Counters>({ contentPresses: 0, drawerOpens: 0 });
  useNoBackSwipeAtTheDrawerEdge();

  return (
    <CountersContext.Provider value={counters}>
      <Drawer.Navigator
        drawerContent={(props) => <DrawerPanel {...props} />}
        screenOptions={{ drawerType: "front", swipeEdgeWidth: DRAWER_EDGE_WIDTH }}
      >
        <Drawer.Screen
          name="Inbox"
          component={InboxScreen}
          options={{
            title: "Drawer And Tabs",
            drawerLabel: "Inbox",
            drawerItemTestID: "drawer-item-inbox",
          }}
        />
        <Drawer.Screen
          name="Sections"
          component={SectionsScreen}
          options={{ drawerItemTestID: "drawer-item-sections" }}
        />
        <Drawer.Screen
          name="Shop"
          component={ShopScreen}
          options={{ drawerItemTestID: "drawer-item-shop" }}
        />
      </Drawer.Navigator>
    </CountersContext.Provider>
  );
}

function Status({ id, value }: { id: string; value: string | number }) {
  return (
    <Text testID={id} style={lab.status}>
      {id}: {value}
    </Text>
  );
}

function DrawerPanel(props: DrawerContentComponentProps) {
  const [counters] = useContext(CountersContext);

  return (
    <DrawerContentScrollView {...props}>
      <View style={lab.content}>
        <Status id="panel-content-presses" value={counters.contentPresses} />
        <Status id="panel-drawer-opens" value={counters.drawerOpens} />
      </View>
      <DrawerItemList {...props} />
    </DrawerContentScrollView>
  );
}

function DrawerStatus() {
  const status = useDrawerStatus();
  const focused = useIsFocused();
  const [, setCounters] = useContext(CountersContext);

  useEffect(() => {
    if (focused && status === "open") setCounters((now) => ({ ...now, drawerOpens: now.drawerOpens + 1 }));
  }, [focused, status, setCounters]);

  return <Status id="drawer" value={status} />;
}

function InboxScreen() {
  const navigation = useNavigation<DrawerNavigationProp<DrawerRoutes>>();
  const [counters, setCounters] = useContext(CountersContext);

  return (
    <View style={lab.screen}>
      <View style={lab.content}>
        <Text style={lab.hint}>
          The drawer opens from its header button or a swipe from the left edge, over this screen.
        </Text>
        <DrawerStatus />
        <Status id="drawer-opens" value={counters.drawerOpens} />
        <Status id="content-presses" value={counters.contentPresses} />
        <TouchableOpacity
          testID="open-sections"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => navigation.navigate("Sections")}
        >
          <Text style={lab.buttonText}>Open top tabs</Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="open-shop"
          accessibilityRole="button"
          style={lab.button}
          onPress={() => navigation.navigate("Shop")}
        >
          <Text style={lab.buttonText}>Open bottom tabs</Text>
        </TouchableOpacity>
        <TouchableOpacity
          testID="content-button"
          accessibilityRole="button"
          style={[lab.button, lab.buttonMuted, styles.contentButton]}
          onPress={() => setCounters((now) => ({ ...now, contentPresses: now.contentPresses + 1 }))}
        >
          <Text style={lab.buttonText}>Tap</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function SectionPage({ route }: { route: { name: string } }) {
  const [presses, setPresses] = useState(0);
  const id = route.name.toLowerCase();

  return (
    <View style={lab.content}>
      <Text testID={`page-${id}`} style={lab.heading}>
        page: {id}
      </Text>
      <Status id={`${id}-presses`} value={presses} />
      <TouchableOpacity
        testID={`press-${id}`}
        accessibilityRole="button"
        style={lab.button}
        onPress={() => setPresses((count) => count + 1)}
      >
        <Text style={lab.buttonText}>Press {id}</Text>
      </TouchableOpacity>
    </View>
  );
}

function SectionsScreen() {
  const [focused, setFocused] = useState("news");
  const [tabPresses, setTabPresses] = useState(0);

  return (
    <View style={lab.screen}>
      <View style={lab.content}>
        <DrawerStatus />
        <Status id="focused-section" value={focused} />
        <Status id="tab-presses" value={tabPresses} />
      </View>
      <TopTabs.Navigator
        tabBar={(props) => (
          <View testID="section-tab-bar" collapsable={false}>
            <MaterialTopTabBar {...props} />
          </View>
        )}
        screenOptions={{ tabBarScrollEnabled: true, tabBarItemStyle: { width: SECTION_TAB_WIDTH } }}
        screenListeners={({ route }) => ({
          focus: () => setFocused(route.name.toLowerCase()),
          tabPress: () => setTabPresses((count) => count + 1),
        })}
      >
        {SECTIONS.map((name) => (
          <TopTabs.Screen
            key={name}
            name={name}
            component={SectionPage}
            options={{ tabBarButtonTestID: `section-tab-${name.toLowerCase()}` }}
          />
        ))}
      </TopTabs.Navigator>
    </View>
  );
}

function FeedTab() {
  const [atTop, setAtTop] = useState(true);
  const [pressed, setPressed] = useState("none");

  return (
    <FlatList
      testID="feed-list"
      style={lab.screen}
      data={FEED_ROWS}
      keyExtractor={(row) => String(row)}
      scrollEventThrottle={16}
      onScroll={(event) => setAtTop(event.nativeEvent.contentOffset.y <= 1)}
      stickyHeaderIndices={[0]}
      ListHeaderComponent={
        <View style={[lab.content, styles.feedStatus]}>
          <DrawerStatus />
          <Status id="feed-at-top" value={atTop ? "yes" : "no"} />
          <Status id="feed-row-pressed" value={pressed} />
        </View>
      }
      renderItem={({ item }) => (
        <TouchableOpacity
          testID={`feed-row-${item}`}
          accessibilityRole="button"
          style={lab.row}
          onPress={() => setPressed(`feed-row-${item}`)}
        >
          <Text style={lab.rowText}>Feed row {item}</Text>
        </TouchableOpacity>
      )}
    />
  );
}

function PlainTab({ route }: { route: { name: string } }) {
  const id = route.name.toLowerCase();

  return (
    <View style={[lab.screen, lab.content]}>
      <Text testID={`${id}-screen`} style={lab.heading}>
        {id}-screen: shown
      </Text>
    </View>
  );
}

function ShopScreen() {
  return (
    <BottomTabs.Navigator screenOptions={{ headerShown: false }}>
      <BottomTabs.Screen name="Feed" component={FeedTab} />
      <BottomTabs.Screen name="Saved" component={PlainTab} />
      <BottomTabs.Screen name="Orders" component={PlainTab} options={{ tabBarBadge: 3 }} />
      <BottomTabs.Screen name="Profile" component={PlainTab} />
    </BottomTabs.Navigator>
  );
}

const styles = StyleSheet.create({
  contentButton: {
    alignSelf: "flex-end",
    width: 64,
    paddingHorizontal: 0,
  },
  feedStatus: {
    backgroundColor: "#fff",
  },
});
