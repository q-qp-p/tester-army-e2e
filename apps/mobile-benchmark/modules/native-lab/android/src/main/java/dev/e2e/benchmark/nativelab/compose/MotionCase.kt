package dev.e2e.benchmark.nativelab.compose

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp

private const val TravelDp = 250f
private const val GliderWidthDp = 72f
private const val SpeedDpPerSecond = 160f
private const val NanosPerSecond = 1_000_000_000f

@Composable
internal fun MotionCase(onDone: () -> Unit, onBack: () -> Unit) {
  var motion by rememberSaveable { mutableStateOf(true) }
  var presses by rememberSaveable { mutableIntStateOf(0) }
  var gliderPresses by rememberSaveable { mutableIntStateOf(0) }
  var trackPresses by rememberSaveable { mutableIntStateOf(0) }
  val movingNanos = remember { mutableLongStateOf(0L) }
  val frames = remember { mutableIntStateOf(0) }

  // Frame callbacks keep running when the animator duration scale is 0, which freezes every animation spec.
  LaunchedEffect(motion) {
    if (!motion) return@LaunchedEffect
    var last = withFrameNanos { it }
    while (true) {
      val now = withFrameNanos { it }
      movingNanos.longValue += now - last
      frames.intValue += 1
      last = now
    }
  }

  LabScaffold(title = "Motion", onDone = onDone, navigationIcon = { UpButton(onBack) }) {
    StatusBlock {
      StatusLine("motion", if (motion) "on" else "off")
      StatusLine("motion-presses", presses.toString())
      StatusLine("glider-presses", gliderPresses.toString())
      StatusLine("track-presses", trackPresses.toString())
    }
    Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
      Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Button(onClick = { presses += 1 }, modifier = Modifier.testTag("motion-button")) { Text("Press") }
        OutlinedButton(onClick = { motion = !motion }, modifier = Modifier.testTag("motion-toggle")) {
          Text(if (motion) "Stop motion" else "Start motion")
        }
      }
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
        modifier = Modifier
          .fillMaxWidth()
          .height(48.dp),
      ) {
        if (motion) {
          CircularProgressIndicator(modifier = Modifier.testTag("spinner"))
          LinearProgressIndicator(
            modifier = Modifier
              .weight(1f)
              .testTag("bar"),
          )
        }
        Pulse(running = motion)
      }
      FrameText(frames = { frames.intValue })
      Glider(
        movingNanos = { movingNanos.longValue },
        onGlider = { gliderPresses += 1 },
        onTrack = { trackPresses += 1 },
      )
    }
  }
}

@Composable
private fun Pulse(running: Boolean) {
  val color = MaterialTheme.colorScheme.tertiary
  val shape = Modifier
    .size(40.dp)
    .testTag("pulse")
  if (!running) {
    Box(modifier = shape.background(color, CircleShape))
    return
  }
  val transition = rememberInfiniteTransition(label = "pulse")
  val scale by transition.animateFloat(
    initialValue = 0.4f,
    targetValue = 1f,
    animationSpec = infiniteRepeatable(tween(durationMillis = 700, easing = LinearEasing), RepeatMode.Reverse),
    label = "scale",
  )
  Box(
    modifier = shape
      .graphicsLayer {
        scaleX = scale
        scaleY = scale
      }
      .background(color, CircleShape),
  )
}

@Composable
private fun FrameText(frames: () -> Int) {
  Text(text = "frame: ${frames()}", modifier = Modifier.testTag("frame"))
}

@Composable
private fun Glider(movingNanos: () -> Long, onGlider: () -> Unit, onTrack: () -> Unit) {
  Box(
    contentAlignment = Alignment.CenterStart,
    modifier = Modifier
      .size(width = (TravelDp + GliderWidthDp).dp, height = 64.dp)
      .testTag("glider-track")
      .background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(8.dp))
      .clickable(onClick = onTrack),
  ) {
    Button(
      onClick = onGlider,
      contentPadding = PaddingValues(0.dp),
      modifier = Modifier
        .offset { IntOffset(gliderOffsetDp(movingNanos()).dp.roundToPx(), 0) }
        .size(width = GliderWidthDp.dp, height = 48.dp)
        .testTag("glider"),
    ) {
      Text("Glide")
    }
  }
}

private fun gliderOffsetDp(movingNanos: Long): Float {
  val lap = (movingNanos / NanosPerSecond * SpeedDpPerSecond) % (2 * TravelDp)
  return if (lap <= TravelDp) lap else 2 * TravelDp - lap
}
