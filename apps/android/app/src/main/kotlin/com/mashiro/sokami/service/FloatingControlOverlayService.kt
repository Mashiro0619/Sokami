package com.mashiro.sokami.service

import android.animation.ValueAnimator
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.util.TypedValue
import android.view.Choreographer
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.widget.LinearLayout
import android.widget.TextView
import com.mashiro.sokami.MainActivity
import com.mashiro.sokami.SokamiApplication
import com.mashiro.sokami.core.ApprovalDecision
import com.mashiro.sokami.core.BackendKind
import com.mashiro.sokami.core.PendingApproval
import com.mashiro.sokami.core.SecretRedactor
import com.mashiro.sokami.core.RiskLevel
import com.mashiro.sokami.core.TurnStatus
import com.mashiro.sokami.localtools.OverlayVisibilityGuard
import com.mashiro.sokami.localtools.TakeoverBridge
import com.mashiro.sokami.ui.R as UiR
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.coroutines.resume
import kotlin.math.abs

/**
 * Optional `SYSTEM_ALERT_WINDOW` edge-docked floating control capsule.
 * Gives the user instant 1-tap Emergency Stop while an agent is running across apps,
 * quick Approve/Deny for low/medium-risk approvals, and hides itself automatically via
 * [OverlayVisibilityGuard] during screenshots so it never contaminates visual frames.
 */
class FloatingControlOverlayService : Service() {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private var windowManager: WindowManager? = null
    private var rootView: LinearLayout? = null
    private var layoutParams: WindowManager.LayoutParams? = null
    private var statusLabel: TextView? = null
    private var stopButton: TextView? = null
    private var approveButton: TextView? = null
    private var denyButton: TextView? = null
    private var rootBg: GradientDrawable? = null
    private var snapAnimator: ValueAnimator? = null

    @Volatile private var pendingQuickApproval: Pair<BackendKind, PendingApproval>? = null

    private data class CapsuleState(
        val running: Boolean,
        val activeCount: Int,
        val approval: Pair<BackendKind, PendingApproval>?,
        val approvalSession: String?,
        val takeoverReason: String?,
    )

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        if (!Settings.canDrawOverlays(this)) {
            stopSelf()
            return
        }
        windowManager = getSystemService(Context.WINDOW_SERVICE) as? WindowManager
        if (windowManager == null) {
            stopSelf()
            return
        }
        createCapsuleView()
        OverlayVisibilityGuard.onToggleHidden = { hidden ->
            mainHandler.post {
                rootView?.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
            }
        }
        OverlayVisibilityGuard.onToggleHiddenSuspend = { hidden ->
            withContext(Dispatchers.Main.immediate) {
                val view = rootView
                view?.visibility = if (hidden) View.INVISIBLE else View.VISIBLE
                if (hidden && view != null && view.isAttachedToWindow) {
                    withTimeoutOrNull(80L) {
                        suspendCancellableCoroutine<Unit> { cont ->
                            val cb = Choreographer.FrameCallback {
                                if (cont.isActive) cont.resume(Unit)
                            }
                            Choreographer.getInstance().postFrameCallback(cb)
                            cont.invokeOnCancellation {
                                Choreographer.getInstance().removeFrameCallback(cb)
                            }
                        }
                    }
                    delay(16L)
                }
            }
        }
        observeAgentState()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!Settings.canDrawOverlays(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        OverlayVisibilityGuard.onToggleHidden = null
        OverlayVisibilityGuard.onToggleHiddenSuspend = null
        snapAnimator?.cancel()
        snapAnimator = null
        mainHandler.removeCallbacksAndMessages(null)
        serviceScope.cancel()
        rootView?.let { view ->
            runCatching { windowManager?.removeViewImmediate(view) }.getOrNull()
        }
        rootView = null
        super.onDestroy()
    }

    private fun dp(value: Float): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, resources.displayMetrics).toInt()

    private fun createCapsuleView() {
        val wm = windowManager ?: return
        val bg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(24f).toFloat()
            setColor(Color.argb(232, 24, 26, 32))
            setStroke(dp(1.5f), Color.argb(140, 148, 163, 184))
        }
        rootBg = bg

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            background = bg
            elevation = dp(8f).toFloat()
            setPadding(dp(12f), dp(8f), dp(12f), dp(8f))
        }

        val label = TextView(this).apply {
            text = getString(UiR.string.overlay_capsule_idle)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            maxWidth = (resources.displayMetrics.widthPixels - dp(48f)).coerceAtLeast(dp(120f))
            setPadding(dp(2f), 0, dp(6f), 0)
        }
        statusLabel = label
        container.addView(label)
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        container.addView(actions)

        val stopBtn = createActionPill(
            text = getString(UiR.string.composer_stop),
            bgColor = Color.argb(240, 220, 38, 38),
        ) {
            it.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
            val app = application as? SokamiApplication ?: return@createActionPill
            app.container.stopAllRunning()
        }
        stopBtn.visibility = View.GONE
        stopButton = stopBtn
        actions.addView(stopBtn)

        val approveBtn = createActionPill(
            text = getString(UiR.string.notif_action_approve),
            bgColor = Color.argb(240, 22, 163, 74),
        ) {
            it.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
            resolvePendingApproval(ApprovalDecision.ALLOW_ONCE)
        }
        approveBtn.visibility = View.GONE
        approveButton = approveBtn
        actions.addView(approveBtn)

        val denyBtn = createActionPill(
            text = getString(UiR.string.notif_action_deny),
            bgColor = Color.argb(240, 185, 28, 28),
        ) {
            it.performHapticFeedback(HapticFeedbackConstants.REJECT)
            resolvePendingApproval(ApprovalDecision.DENY)
        }
        denyBtn.visibility = View.GONE
        denyButton = denyBtn
        actions.addView(denyBtn)

        val lp = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = dp(12f)
            y = dp(180f)
        }
        layoutParams = lp
        container.addOnLayoutChangeListener { v, _, _, _, _, _, _, _, _ ->
            if (!v.isAttachedToWindow) return@addOnLayoutChangeListener
            val metrics = resources.displayMetrics
            val newX = lp.x.coerceIn(0, (metrics.widthPixels - v.width).coerceAtLeast(0))
            val newY = lp.y.coerceIn(0, (metrics.heightPixels - v.height).coerceAtLeast(0))
            if (newX != lp.x || newY != lp.y) {
                snapAnimator?.cancel()
                lp.x = newX
                lp.y = newY
                wm.updateViewLayout(v, lp)
            }
        }

        attachDragAndTapListener(container, lp)
        rootView = container
        runCatching { wm.addView(container, lp) }.onFailure { stopSelf() }
    }

    private fun createActionPill(text: String, bgColor: Int, onClick: (View) -> Unit): TextView {
        val pillBg = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(14f).toFloat()
            setColor(bgColor)
        }
        return TextView(this).apply {
            this.text = text
            gravity = Gravity.CENTER
            minHeight = dp(44f)
            minWidth = dp(48f)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            background = pillBg
            setPadding(dp(10f), dp(4f), dp(10f), dp(4f))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply {
                marginStart = dp(6f)
            }
            setOnClickListener(onClick)
        }
    }

    private fun resolvePendingApproval(decision: ApprovalDecision) {
        val pair = pendingQuickApproval ?: return
        val app = application as? SokamiApplication ?: return
        app.container.appScope.launch {
            val backend = when (pair.first) {
                BackendKind.LOCAL -> app.container.localBackend
                BackendKind.REMOTE -> app.container.remoteBackend
            }
            backend.respondApproval(pair.second.id, decision).onFailure {
                withContext(Dispatchers.Main) {
                    android.widget.Toast.makeText(this@FloatingControlOverlayService, UiR.string.approval_retry, android.widget.Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun attachDragAndTapListener(view: View, lp: WindowManager.LayoutParams) {
        val touchSlop = ViewConfiguration.get(this).scaledTouchSlop
        var startX = 0
        var startY = 0
        var downRawX = 0f
        var downRawY = 0f
        var dragging = false

        view.setOnTouchListener { v, ev ->
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    snapAnimator?.cancel()
                    snapAnimator = null
                    startX = lp.x
                    startY = lp.y
                    downRawX = ev.rawX
                    downRawY = ev.rawY
                    dragging = false
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    val dx = (ev.rawX - downRawX).toInt()
                    val dy = (ev.rawY - downRawY).toInt()
                    if (!dragging && (abs(dx) > touchSlop || abs(dy) > touchSlop)) {
                        dragging = true
                    }
                    if (dragging) {
                        lp.x = startX + dx
                        lp.y = (startY + dy).coerceAtLeast(dp(48f))
                        runCatching { windowManager?.updateViewLayout(v, lp) }
                    }
                    true
                }
                MotionEvent.ACTION_UP -> {
                    if (dragging) {
                        snapToHorizontalEdge(v, lp)
                    } else {
                        v.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
                        openSokamiApp()
                    }
                    true
                }
                else -> false
            }
        }
    }

    private fun snapToHorizontalEdge(view: View, lp: WindowManager.LayoutParams) {
        val screenWidth = resources.displayMetrics.widthPixels
        val margin = dp(10f)
        val viewWidth = view.width.coerceAtLeast(dp(120f))
        val targetX = if (lp.x + viewWidth / 2 < screenWidth / 2) {
            margin
        } else {
            (screenWidth - viewWidth - margin).coerceAtLeast(margin)
        }
        snapAnimator?.cancel()
        snapAnimator = ValueAnimator.ofInt(lp.x, targetX).apply {
            duration = 220L
            interpolator = DecelerateInterpolator()
            addUpdateListener { anim ->
                if (rootView == null || !view.isAttachedToWindow) {
                    anim.cancel()
                    return@addUpdateListener
                }
                lp.x = anim.animatedValue as Int
                runCatching { windowManager?.updateViewLayout(view, lp) }.getOrNull()
            }
            start()
        }
    }

    private fun openSokamiApp() {
        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            pendingQuickApproval?.let { (backend, approval) ->
                putExtra(AgentForegroundService.EXTRA_NAV_BACKEND, backend.name)
                putExtra(AgentForegroundService.EXTRA_NAV_SESSION_ID, approval.sessionId)
            }
        }
        runCatching { startActivity(intent) }
    }

    private fun observeAgentState() {
        val app = application as? SokamiApplication ?: return
        serviceScope.launch {
            combine(
                app.container.localBackend.state,
                app.container.remoteBackend.state,
                TakeoverBridge.pending,
            ) { local, remote, takeover ->
                val localFromList = local.sessions.count { it.lastTurn?.status == TurnStatus.RUNNING }
                val localActive = local.content?.turns?.count { it.turn.status == TurnStatus.RUNNING } ?: 0
                val localRunning = maxOf(localFromList, localActive)
                val remoteFromList = remote.sessions.count { it.lastTurn?.status == TurnStatus.RUNNING }
                val remoteActive = remote.content?.turns?.count { it.turn.status == TurnStatus.RUNNING } ?: 0
                val remoteRunning = maxOf(remoteFromList, remoteActive)
                val approval = local.approvals.firstOrNull()?.let { BackendKind.LOCAL to it }
                    ?: remote.approvals.firstOrNull()?.let { BackendKind.REMOTE to it }
                CapsuleState(
                    running = localRunning + remoteRunning > 0,
                    activeCount = localRunning + remoteRunning,
                    approval = approval,
                    approvalSession = approval?.let { (kind, pending) ->
                        val current = if (kind == BackendKind.LOCAL) local else remote
                        current.sessions.firstOrNull { it.id == pending.sessionId }?.title
                            ?.takeIf { it.isNotBlank() } ?: pending.sessionId
                    },
                    takeoverReason = takeover?.reason,
                )
            }.distinctUntilChanged().collect { st ->
                renderCapsule(st)
            }
        }
    }

    private fun renderCapsule(state: CapsuleState) {
        val label = statusLabel ?: return
        val stopBtn = stopButton ?: return
        val approveBtn = approveButton ?: return
        val denyBtn = denyButton ?: return
        val bg = rootBg ?: return

        val approvalPair = state.approval
        pendingQuickApproval = approvalPair
        label.maxLines = if (approvalPair != null) 3 else 1

        when {
            approvalPair != null -> {
                val approval = approvalPair.second
                val backend = getString(if (approvalPair.first == BackendKind.LOCAL) UiR.string.backend_local else UiR.string.backend_remote)
                val risk = getString(when (approval.riskLevel) {
                    RiskLevel.LOW -> UiR.string.risk_low
                    RiskLevel.MEDIUM -> UiR.string.risk_medium
                    RiskLevel.HIGH -> UiR.string.risk_high
                    RiskLevel.CRITICAL -> UiR.string.risk_critical
                })
                val target = approval.command ?: approval.paths.firstOrNull() ?: approval.domain ?: approval.mcpServer ?: approval.summary
                val heading = getString(UiR.string.approval_capsule_heading, backend, risk, state.approvalSession?.take(36))
                val detail = getString(UiR.string.approval_capsule_target, approval.toolName, target)
                label.text = SecretRedactor.redact("$heading\n$detail")
                stopBtn.visibility = View.VISIBLE
                approveBtn.visibility = if (approval.canQuickApprove) View.VISIBLE else View.GONE
                denyBtn.visibility = if (approval.permits(ApprovalDecision.DENY)) View.VISIBLE else View.GONE
                bg.setStroke(dp(2f), Color.argb(235, 245, 158, 11))
            }
            state.takeoverReason != null -> {
                label.text = getString(UiR.string.overlay_capsule_takeover)
                stopBtn.visibility = View.VISIBLE
                approveBtn.visibility = View.GONE
                denyBtn.visibility = View.GONE
                bg.setStroke(dp(2f), Color.argb(235, 251, 146, 60))
            }
            state.running -> {
                label.text = getString(UiR.string.overlay_capsule_running, state.activeCount)
                stopBtn.visibility = View.VISIBLE
                approveBtn.visibility = View.GONE
                denyBtn.visibility = View.GONE
                bg.setStroke(dp(2f), Color.argb(235, 99, 102, 241))
            }
            else -> {
                label.text = getString(UiR.string.overlay_capsule_idle)
                stopBtn.visibility = View.GONE
                approveBtn.visibility = View.GONE
                denyBtn.visibility = View.GONE
                bg.setStroke(dp(1.5f), Color.argb(140, 148, 163, 184))
            }
        }
    }

    companion object {
        fun syncRunning(context: Context, enabled: Boolean) {
            val intent = Intent(context, FloatingControlOverlayService::class.java)
            if (enabled && Settings.canDrawOverlays(context)) {
                runCatching { context.startService(intent) }
            } else {
                runCatching { context.stopService(intent) }
            }
        }
    }
}
