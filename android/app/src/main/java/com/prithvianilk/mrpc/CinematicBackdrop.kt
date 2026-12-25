package com.prithvianilk.mrpc

import android.content.Context
import android.graphics.Matrix
import android.graphics.SurfaceTexture
import android.graphics.drawable.GradientDrawable
import android.media.MediaPlayer
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import kotlin.math.max

class CinematicBackdrop(context: Context) : FrameLayout(context), TextureView.SurfaceTextureListener {
    private val video = TextureView(context).apply {
        alpha = 0f
        surfaceTextureListener = this@CinematicBackdrop
    }
    private var player: MediaPlayer? = null
    private var surface: Surface? = null
    private var prepared = false
    private var playingRequested = false

    init {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        addView(ImageView(context).apply {
            scaleType = ImageView.ScaleType.CENTER_CROP
            setImageResource(R.drawable.hero_poster)
        }, LayoutParams(-1, -1))
        addView(video, LayoutParams(-1, -1))
        addView(View(context).apply {
            background = GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(0xd9fbf8f3.toInt(), 0x26fbf8f3, 0x00000000))
        }, LayoutParams(-1, -1))
    }

    fun setPlaying(playing: Boolean) {
        playingRequested = playing
        val media = player ?: return
        if (!prepared) return
        if (playing) media.start() else if (media.isPlaying) media.pause()
    }

    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, width: Int, height: Int) {
        val output = Surface(texture)
        surface = output
        val media = MediaPlayer()
        player = media
        try {
            resources.openRawResourceFd(R.raw.hero_landscape).use { source ->
                media.setDataSource(source.fileDescriptor, source.startOffset, source.length)
            }
            media.setSurface(output)
            media.isLooping = true
            media.setVolume(0f, 0f)
            media.setOnVideoSizeChangedListener { _, videoWidth, videoHeight -> crop(videoWidth, videoHeight) }
            media.setOnPreparedListener {
                prepared = true
                crop(it.videoWidth, it.videoHeight)
                setPlaying(playingRequested)
            }
            media.setOnInfoListener { _, event, _ ->
                if (event != MediaPlayer.MEDIA_INFO_VIDEO_RENDERING_START) false
                else { video.alpha = 1f; true }
            }
            media.setOnErrorListener { _, _, _ -> releasePlayer(); true }
            media.prepareAsync()
        } catch (_: Exception) {
            releasePlayer()
        }
    }

    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, width: Int, height: Int) {
        if (prepared) player?.let { crop(it.videoWidth, it.videoHeight) }
    }

    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
        releasePlayer()
        return true
    }

    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) = Unit

    private fun crop(videoWidth: Int, videoHeight: Int) {
        if (videoWidth == 0 || videoHeight == 0 || video.width == 0 || video.height == 0) return
        val scale = max(video.width.toFloat() / videoWidth, video.height.toFloat() / videoHeight)
        video.setTransform(Matrix().apply {
            setScale(videoWidth * scale / video.width, videoHeight * scale / video.height,
                video.width / 2f, video.height / 2f)
        })
    }

    private fun releasePlayer() {
        player?.release()
        player = null
        surface?.release()
        surface = null
        prepared = false
        video.alpha = 0f
    }
}
