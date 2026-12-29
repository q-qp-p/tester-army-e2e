package dev.e2e.benchmark.nativelab.views

import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.os.Bundle
import android.view.Choreographer
import android.view.View
import android.view.animation.LinearInterpolator
import androidx.fragment.app.Fragment
import dev.e2e.benchmark.nativelab.R
import dev.e2e.benchmark.nativelab.databinding.NativeLabFragmentMotionBinding

private const val TravelDp = 250f
private const val SpeedDpPerSecond = 160f
private const val NanosPerSecond = 1_000_000_000f
private const val SpinMillis = 1400L

internal class MotionFragment : Fragment(R.layout.native_lab_fragment_motion) {
  private var binding: NativeLabFragmentMotionBinding? = null
  private var spin: ObjectAnimator? = null
  private var motion = true
  private var presses = 0
  private var gliderPresses = 0
  private var trackPresses = 0
  private var frames = 0
  private var movingNanos = 0L
  private var lastFrameNanos = 0L

  // Frame callbacks keep running when the animator duration scale is 0, which freezes every animator.
  private val onFrame = object : Choreographer.FrameCallback {
    override fun doFrame(frameTimeNanos: Long) {
      val binding = binding ?: return
      if (lastFrameNanos != 0L) movingNanos += frameTimeNanos - lastFrameNanos
      lastFrameNanos = frameTimeNanos
      frames += 1
      binding.frame.text = "frame: $frames"
      binding.glider.translationX = gliderOffsetDp(movingNanos) * resources.displayMetrics.density
      Choreographer.getInstance().postFrameCallback(this)
    }
  }

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    val binding = NativeLabFragmentMotionBinding.bind(view).also { binding = it }
    spin = ObjectAnimator.ofFloat(binding.pulse, View.ROTATION, 0f, 360f).apply {
      duration = SpinMillis
      interpolator = LinearInterpolator()
      repeatCount = ValueAnimator.INFINITE
    }
    binding.motionButton.setOnClickListener {
      presses += 1
      render()
    }
    binding.motionToggle.setOnClickListener {
      motion = !motion
      setRunning(motion)
      render()
    }
    binding.glider.setOnClickListener {
      gliderPresses += 1
      render()
    }
    binding.gliderTrack.setOnClickListener {
      trackPresses += 1
      render()
    }
    binding.frame.text = "frame: $frames"
    render()
  }

  override fun onStart() {
    super.onStart()
    setRunning(motion)
  }

  override fun onStop() {
    setRunning(false)
    super.onStop()
  }

  override fun onDestroyView() {
    spin?.cancel()
    spin = null
    binding = null
    super.onDestroyView()
  }

  private fun setRunning(running: Boolean) {
    val binding = binding ?: return
    val spin = spin ?: return
    Choreographer.getInstance().removeFrameCallback(onFrame)
    lastFrameNanos = 0L
    val indicators = if (running) View.VISIBLE else View.INVISIBLE
    binding.spinner.visibility = indicators
    binding.bar.visibility = indicators
    if (!running) {
      spin.pause()
      return
    }
    Choreographer.getInstance().postFrameCallback(onFrame)
    if (spin.isStarted) spin.resume() else spin.start()
  }

  private fun render() {
    val binding = binding ?: return
    binding.motion.text = "motion: ${if (motion) "on" else "off"}"
    binding.motionPresses.text = "motion-presses: $presses"
    binding.gliderPresses.text = "glider-presses: $gliderPresses"
    binding.trackPresses.text = "track-presses: $trackPresses"
    binding.motionToggle.text = if (motion) "Stop motion" else "Start motion"
  }
}

private fun gliderOffsetDp(movingNanos: Long): Float {
  val lap = (movingNanos / NanosPerSecond * SpeedDpPerSecond) % (2 * TravelDp)
  return if (lap <= TravelDp) lap else 2 * TravelDp - lap
}
