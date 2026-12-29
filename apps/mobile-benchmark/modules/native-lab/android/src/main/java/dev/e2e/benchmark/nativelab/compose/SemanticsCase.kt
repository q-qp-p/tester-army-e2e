package dev.e2e.benchmark.nativelab.compose

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.testTag
import androidx.compose.ui.unit.dp
import dev.e2e.benchmark.nativelab.R

private const val Rating = 4

@Composable
internal fun SemanticsCase(onDone: () -> Unit, onBack: () -> Unit) {
  var cardPresses by rememberSaveable { mutableIntStateOf(0) }
  var trackPresses by rememberSaveable { mutableIntStateOf(0) }
  var sharePresses by rememberSaveable { mutableIntStateOf(0) }
  var airplane by rememberSaveable { mutableStateOf(false) }
  var submitPresses by rememberSaveable { mutableIntStateOf(0) }
  var canvasPresses by rememberSaveable { mutableIntStateOf(0) }

  LabScaffold(title = "Semantics", onDone = onDone, navigationIcon = { UpButton(onBack) }) {
    StatusBlock {
      StatusLine("card-presses", cardPresses.toString())
      StatusLine("track-presses", trackPresses.toString())
      StatusLine("share-presses", sharePresses.toString())
      StatusLine("airplane", if (airplane) "on" else "off")
      StatusLine("submit-presses", submitPresses.toString())
      StatusLine("canvas-presses", canvasPresses.toString())
    }
    Column(
      modifier = Modifier
        .verticalScroll(rememberScrollState())
        .padding(16.dp),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Text(
        text = "Recent orders",
        style = MaterialTheme.typography.titleLarge,
        modifier = Modifier
          .testTag("orders-heading")
          .semantics { heading() },
      )
      Card(
        modifier = Modifier
          .fillMaxWidth()
          .testTag("order-card")
          .semantics(mergeDescendants = true) {}
          .clickable { cardPresses += 1 },
      ) {
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.SpaceBetween,
          modifier = Modifier
            .fillMaxWidth()
            .padding(16.dp),
        ) {
          Column {
            Text("Order 1042", style = MaterialTheme.typography.titleMedium)
            Text("Arrives Friday")
          }
          Button(onClick = { trackPresses += 1 }, modifier = Modifier.testTag("track-button")) { Text("Track") }
        }
      }
      Row(
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        modifier = Modifier.clearAndSetSemantics {
          testTag = "rating"
          contentDescription = "Rated $Rating out of 5"
        },
      ) {
        repeat(5) { index ->
          Icon(
            painterResource(R.drawable.native_lab_ic_star),
            contentDescription = "Star ${index + 1}",
            tint = if (index < Rating) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant,
          )
        }
        Text("$Rating.0")
      }
      IconButton(onClick = { sharePresses += 1 }, modifier = Modifier.testTag("share-button")) {
        Icon(painterResource(R.drawable.native_lab_ic_share), contentDescription = "Share order")
      }
      Row(
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = 56.dp)
          .toggleable(value = airplane, role = Role.Switch, onValueChange = { airplane = it })
          .semantics { stateDescription = if (airplane) "Flying" else "Grounded" }
          .testTag("airplane-toggle"),
      ) {
        Text("Airplane mode")
        Box(
          contentAlignment = if (airplane) Alignment.CenterEnd else Alignment.CenterStart,
          modifier = Modifier
            .size(width = 52.dp, height = 32.dp)
            .clip(CircleShape)
            .background(if (airplane) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline)
            .padding(4.dp),
        ) {
          Box(
            modifier = Modifier
              .size(24.dp)
              .clip(CircleShape)
              .background(MaterialTheme.colorScheme.surface),
          )
        }
      }
      Button(onClick = { submitPresses += 1 }, enabled = false, modifier = Modifier.testTag("submit-button")) {
        Text("Submit order")
      }
      val canvasColor = MaterialTheme.colorScheme.tertiary
      Canvas(
        modifier = Modifier
          .size(96.dp)
          .testTag("canvas-control")
          .semantics {
            role = Role.Button
            contentDescription = "Reorder"
            onClick {
              canvasPresses += 1
              true
            }
          }
          .pointerInput(Unit) { detectTapGestures { canvasPresses += 1 } },
      ) {
        drawCircle(canvasColor)
      }
    }
  }
}
