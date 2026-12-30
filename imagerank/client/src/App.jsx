import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import axios from 'axios'
import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import Slider from '@mui/material/Slider'
import { useTheme } from '@mui/material/styles'
import { TransformComponent, TransformWrapper } from 'react-zoom-pan-pinch'
import {
  getParticipantId,
  getStoredDemographics,
  getStudyPlaylist,
  getStudyPosition,
  getTourSeen,
  setStudyPlaylist,
  setStudyPosition,
  setTourSeen,
} from './lib/session'
import { endDeniedSession, participantHeaders } from './lib/auth'
import { buildPlaylist, DEFAULT_GRADING_MS } from './lib/playlist'
import StudyTour from './components/StudyTour'
import ImageInfoButton from './components/ImageInfo'
import ContactPrefs from './components/ContactPrefs'
import ShareStudy from './components/ShareStudy'
import LanguageSwitcher from './components/LanguageSwitcher'
import { buildTourSteps } from './lib/tourSteps'
import { useT } from './lib/i18n'
import './App.css'

// Matches the assumption made in the demographics form, where participants are no
// longer asked how long they have (issue #51).
const DEFAULT_TIME_BUDGET_MINUTES = 20

// A focused window with no mouse/keyboard/scroll activity for this long is
// treated as idle (issue #28). Generous enough that a short pause while
// comparing images isn't miscounted; tune here if it proves too eager.
const IDLE_THRESHOLD_MS = 10000
const DEFAULT_VIEWPORT = {
  scale: 1,
  positionX: 0,
  positionY: 0,
}

function getImageKey(collectionId, imageId) {
  return `${collectionId}:${imageId}`
}

function ensureImageState(imageState = {}) {
  return {
    currentLevel: imageState.currentLevel ?? 0,
    furthestVisitedLevel: imageState.furthestVisitedLevel ?? 0,
    mostRealisticLevel: imageState.mostRealisticLevel ?? null,
    favoriteLevel: imageState.favoriteLevel ?? null,
  }
}

// Position of a level along the slider track, as a percentage (0-100).
function levelPercent(level, maxLevel) {
  if (maxLevel <= 0 || level == null) {
    return 0
  }
  return (level / maxLevel) * 100
}

// The exploration gate (issues #35/#36): accept advancing once the participant
// has moved the slider at least one step past the start — no longer a fraction
// of the range, and no longer requiring a favorite/realistic selection. maxLevel
// 0 (only the original) has nothing to explore, so it always passes.
function hasExploredEnough(imageState, maxLevel) {
  return imageState.furthestVisitedLevel >= 1 || maxLevel === 0
}

function collectImageUrls(image) {
  return image?.variants?.map((variant) => variant.url).filter(Boolean) ?? []
}

function App() {
  const t = useT()
  const theme = useTheme()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  // Re-rank mode (issue #23): /study?rerank=collectionId:imageId reopens the
  // grading interface for one already-ranked image so the participant can
  // revise it. The normal playlist, progress, and completion flow are bypassed.
  const reRankTarget = useMemo(() => {
    const raw = searchParams.get('rerank')
    if (!raw) {
      return null
    }
    const separator = raw.indexOf(':')
    if (separator === -1) {
      return null
    }
    return { collectionId: raw.slice(0, separator), imageId: raw.slice(separator + 1) }
  }, [searchParams])
  const isReRank = Boolean(reRankTarget)
  const transformRef = useRef(null)
  const preloadPromisesRef = useRef(new Map())
  const [library, setLibrary] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  // The participant's assigned playlist ({ collectionId, imageId }[]) and their
  // current position within it. The playlist is sized to the time budget they
  // reported and excludes images they have already ranked (issue #19).
  const [playlist, setPlaylist] = useState([])
  const [position, setPosition] = useState(0)
  const [imageStates, setImageStates] = useState({})
  const [message, setMessage] = useState(null)
  const [toastClosing, setToastClosing] = useState(false)
  const [viewportTransform, setViewportTransform] = useState(DEFAULT_VIEWPORT)
  // Max zoom, capped so the image can't exceed 200% of the browser width
  // (issue #32). Recomputed from the rendered image + window size; 8 is a safe
  // fallback until the first measurement.
  const [maxZoomScale, setMaxZoomScale] = useState(8)
  const stageImageRef = useRef(null)
  // Peak zoom reached per image (issue #33): { [imageKey]: { scale, pct } }
  // where pct is the on-screen image width as a percentage of the window width.
  const peakZoomRef = useRef({})
  // Tracks which image the viewport transform was last applied for, so zoom is
  // preserved across levels of one image but reset between images (issue #34).
  const appliedImageKeyRef = useRef(null)
  // The variant url the loading modal has finished covering. Visibility is derived
  // from this rather than stored, so the modal never needs assigning during render
  // or synchronously from an effect (see the loading effect below).
  const [clearedModalUrl, setClearedModalUrl] = useState(null)
  const [isFinished, setIsFinished] = useState(false)
  // "I have more time" controls on the completion screen.
  const [moreMinutes, setMoreMinutes] = useState(10)
  const [addingMore, setAddingMore] = useState(false)
  const [noMoreImages, setNoMoreImages] = useState(false)
  // Seeds the contact opt-ins on the completion screen (issue #45) from
  // whatever the participant has already told us.
  const [contactPrefs, setContactPrefs] = useState({
    results: false,
    futureStudies: false,
    email: '',
  })
  // "Tour mode" (issue #15): a guided walkthrough of the grading interface. It
  // auto-launches the first time a participant reaches the study (tracked in
  // localStorage); the top-bar [?] button replays it on demand. The tour
  // component only renders once an image is on screen, so run=true here never
  // starts Joyride before its target elements exist.
  const [runTour, setRunTour] = useState(() => !getTourSeen())
  const loadedImageUrlsRef = useRef(new Set())
  const participantIdRef = useRef(null)
  const gradingStartRef = useRef(0)
  const accumulatedMsRef = useRef({})
  // Idle tracking (issue #28): idle_ms is the portion of grading time the
  // participant was inactive — window blurred/hidden, or focused but with no
  // mouse/keyboard/scroll activity for longer than IDLE_THRESHOLD_MS. It runs in
  // parallel with the grading clock above and is a subset of grading_ms.
  const accumulatedIdleMsRef = useRef({})
  const idleStartRef = useRef(0) // timestamp the current idle segment began; 0 when active
  const idleTimerRef = useRef(null)
  // True for the brief window around a click that itself raised a new toast, so
  // the dismiss-on-click listener doesn't immediately close that fresh toast.
  const justNotifiedRef = useRef(false)

  // Load the library and (for a returning participant) their saved progress,
  // then resume at the position they left off. A missing session means the
  // participant skipped demographics, so send them there first.
  useEffect(() => {
    const participantId = getParticipantId()
    if (!participantId) {
      navigate('/demographics', { replace: true })
      return
    }
    participantIdRef.current = participantId

    async function load() {
      try {
        const [libraryResponse, participantResponse, statsResponse, countsResponse] = await Promise.all([
          axios.get('/api/library'),
          axios
            .get(`/api/participants/${participantId}`, { headers: participantHeaders() })
            .catch((error) => error.response ?? null),
          axios.get('/api/stats/median-grading-ms').catch(() => null),
          axios.get('/api/stats/collection-counts').catch(() => null),
        ])

        // Nothing ranked under this participant would be saved, so stop here
        // rather than let them work through the study for nothing.
        if (participantResponse?.status === 401) {
          // Unless the session has already been replaced while this was loading.
          if (getParticipantId() === participantId) {
            navigate(endDeniedSession(), { replace: true })
          }
          return
        }

        const libraryData = libraryResponse.data
        setLibrary(libraryData)
        const collectionsData = libraryData.collections ?? []

        // Restore prior rankings so markers, the exploration gate, and the
        // completion check all reflect what the participant already did. Track
        // which images already carry a decision so we never assign them again.
        const participantRow = participantResponse?.data?.participant
        setContactPrefs({
          results: Boolean(participantRow?.results_opt_in),
          futureStudies: Boolean(participantRow?.future_studies_opt_in),
          email: getStoredDemographics()?.email ?? '',
        })

        const rankings = participantResponse?.data?.rankings ?? []
        const restored = {}
        const rankedKeys = new Set()
        for (const ranking of rankings) {
          const key = getImageKey(ranking.collection_id, ranking.image_id)
          restored[key] = ensureImageState({
            currentLevel: 0,
            furthestVisitedLevel: ranking.furthest_visited_level ?? 0,
            mostRealisticLevel: ranking.most_realistic_level,
            favoriteLevel: ranking.favorite_level,
          })
          if (ranking.most_realistic_level != null || ranking.favorite_level != null) {
            rankedKeys.add(key)
          }
        }
        if (rankings.length > 0) {
          setImageStates(restored)
        }

        // The set of image keys that actually exist in the current library, so a
        // stale stored playlist (an image removed from S3) is silently dropped.
        const validKeys = new Set()
        for (const collection of collectionsData) {
          for (const image of collection.images) {
            validKeys.add(getImageKey(collection.id, image.id))
          }
        }

        // Re-rank mode: show only the requested image. Leave the stored playlist
        // and position untouched so the participant resumes their real study
        // exactly where they left off after they finish revising.
        if (reRankTarget) {
          const targetKey = getImageKey(reRankTarget.collectionId, reRankTarget.imageId)
          if (!validKeys.has(targetKey)) {
            navigate('/rankings', { replace: true })
            return
          }
          setPlaylist([{ collectionId: reRankTarget.collectionId, imageId: reRankTarget.imageId }])
          setPosition(0)
          return
        }

        // Resume an existing playlist, or build one sized to the participant's
        // time budget — interleaving collections and skipping ranked images.
        let playlistData = (getStudyPlaylist() ?? []).filter((item) =>
          validKeys.has(getImageKey(item.collectionId, item.imageId)),
        )
        if (playlistData.length === 0) {
          const gradingMs = statsResponse?.data?.medianMs || DEFAULT_GRADING_MS
          const budgetMinutes = Number(
            getStoredDemographics()?.timeBudgetMinutes
              ?? participantResponse?.data?.participant?.time_budget_minutes,
          ) || DEFAULT_TIME_BUDGET_MINUTES
          playlistData = buildPlaylist({
            collections: collectionsData,
            budgetSeconds: budgetMinutes * 60,
            secondsPerImage: gradingMs / 1000,
            excludeKeys: rankedKeys,
            collectionCounts: countsResponse?.data?.counts ?? {},
          })
          setStudyPlaylist(playlistData)
          setStudyPosition(0)
        }
        setPlaylist(playlistData)

        // Resume at the saved position, clamped to the playlist bounds.
        const savedIndex = Math.min(Math.max(getStudyPosition(), 0), Math.max(0, playlistData.length - 1))
        setPosition(savedIndex)

        // Go straight to the thank-you screen when there is nothing left to do:
        // the assigned set is already fully ranked, or a returning participant
        // has ranked every image in the study (so no playlist could be built).
        const allGraded = playlistData.length > 0 && playlistData.every((item) =>
          rankedKeys.has(getImageKey(item.collectionId, item.imageId)),
        )
        if (playlistData.length === 0) {
          setNoMoreImages(true)
          setIsFinished(true)
        } else if (allGraded) {
          setIsFinished(true)
        }
      } catch (error) {
        setLoadError(error.response?.data?.error ?? 'Failed to load images from the server.')
      } finally {
        setLoading(false)
      }
    }

    load()
  }, [navigate, reRankTarget])

  // Persist the navigation position so a returning participant resumes here.
  // Skipped in re-rank mode, which must not clobber the real study position.
  useEffect(() => {
    if (playlist.length === 0 || isReRank) {
      return
    }
    setStudyPosition(position)
  }, [position, playlist.length, isReRank])

  const collections = useMemo(() => library?.collections ?? [], [library])
  // Resolve the current playlist entry to its collection and image.
  const currentItem = playlist[position] ?? null
  const selectedCollection = currentItem
    ? collections.find((collection) => collection.id === currentItem.collectionId) ?? null
    : null
  const currentImage = selectedCollection?.images.find((image) => image.id === currentItem?.imageId) ?? null
  const imageKey = currentImage && selectedCollection ? getImageKey(selectedCollection.id, currentImage.id) : ''
  const imageState = ensureImageState(imageStates[imageKey])
  const currentVariant = currentImage?.variants.find((variant) => variant.level === imageState.currentLevel) ?? currentImage?.variants[0] ?? null
  const currentVariantUrl = currentVariant?.url ?? null
  // Derived, not stored. The set of loaded urls is a ref because preloading must
  // not re-render the study, so it is read here to keep an already-cached variant
  // from showing the modal at all; `clearedModalUrl` covers the case where the
  // image finished loading while the modal was up.
  const showLoadingModal =
    currentVariantUrl != null &&
    clearedModalUrl !== currentVariantUrl &&
    !loadedImageUrlsRef.current.has(currentVariantUrl)
  const maxLevel = currentImage?.maxLevel ?? 0
  // Navigation flows through the assigned playlist, so the top-bar label reads
  // "<collection> image X of <total>".
  const totalImageCount = playlist.length
  const canGoBack = position > 0
  const isLastImageOverall = position >= totalImageCount - 1

  // Every image this participant has ranked across all sessions — prior
  // rankings restored at load plus anything graded since — not just the current
  // playlist. Shown on the completion screen.
  const totalRankedCount = useMemo(
    () =>
      Object.values(imageStates).reduce((sum, state) => {
        const resolved = ensureImageState(state)
        return sum + (resolved.mostRealisticLevel != null || resolved.favoriteLevel != null ? 1 : 0)
      }, 0),
    [imageStates],
  )

  // No effect seeds imageStates[imageKey]: every read runs through
  // ensureImageState and every write derives from ensureImageState(previous), so a
  // missing entry and a default-seeded one are indistinguishable. Seeding one here
  // only cost an extra render per image.

  // Start the grading clock fresh whenever a different image becomes active.
  useEffect(() => {
    if (!imageKey) {
      return
    }
    gradingStartRef.current = Date.now()
  }, [imageKey])

  // Idle tracking (issue #28). While an image is being graded, accumulate the
  // time the participant is inactive: a blurred or hidden window is idle
  // immediately, and a focused window with no mouse/keyboard/scroll/touch
  // activity for IDLE_THRESHOLD_MS is idle until activity resumes. The open
  // segment is banked to the current image on teardown (i.e. when the image
  // changes), so idle_ms lines up with the same image's grading_ms.
  useEffect(() => {
    if (!imageKey) {
      return undefined
    }

    // Each image starts active; the idle countdown arms below.
    idleStartRef.current = 0

    function closeIdleSegment() {
      if (idleStartRef.current) {
        accumulatedIdleMsRef.current[imageKey] =
          (accumulatedIdleMsRef.current[imageKey] ?? 0) + (Date.now() - idleStartRef.current)
        idleStartRef.current = 0
      }
    }

    function beginIdle() {
      if (!idleStartRef.current) {
        idleStartRef.current = Date.now()
      }
    }

    function armIdleTimer() {
      window.clearTimeout(idleTimerRef.current)
      idleTimerRef.current = window.setTimeout(beginIdle, IDLE_THRESHOLD_MS)
    }

    // Any interaction ends an idle stretch and restarts the inactivity timer.
    function handleActivity() {
      closeIdleSegment()
      armIdleTimer()
    }

    function handleVisibility() {
      if (document.hidden) {
        window.clearTimeout(idleTimerRef.current)
        beginIdle()
      } else {
        handleActivity()
      }
    }

    function handleBlur() {
      window.clearTimeout(idleTimerRef.current)
      beginIdle()
    }

    const activityEvents = ['mousemove', 'mousedown', 'keydown', 'wheel', 'touchstart']
    activityEvents.forEach((type) => window.addEventListener(type, handleActivity, { passive: true }))
    window.addEventListener('focus', handleActivity)
    window.addEventListener('blur', handleBlur)
    document.addEventListener('visibilitychange', handleVisibility)
    armIdleTimer()

    return () => {
      window.clearTimeout(idleTimerRef.current)
      closeIdleSegment()
      activityEvents.forEach((type) => window.removeEventListener(type, handleActivity))
      window.removeEventListener('focus', handleActivity)
      window.removeEventListener('blur', handleBlur)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [imageKey])

  // Build the tour steps for the current image; drop the closing "Next image"
  // step on the last image, where that button is replaced by Finish.
  const tourSteps = useMemo(
    () => buildTourSteps(t, { isLastImage: isLastImageOverall }),
    // `t` belongs here: switching language mid-study should rebuild the steps.
    [isLastImageOverall, t],
  )

  function closeTour() {
    setRunTour(false)
    setTourSeen()
  }

  // The per-navigation submit covers in-app moves; this captures the image still
  // on screen if the participant closes or refreshes the tab. keepalive lets the
  // request outlive the page, as sendBeacon does, but can carry headers.
  useEffect(() => {
    function handleBeforeUnload() {
      const participantId = participantIdRef.current
      if (!participantId || !currentImage || !selectedCollection || !imageKey) {
        return
      }

      const now = Date.now()
      const elapsed = Math.max(0, now - gradingStartRef.current)
      const idleOpen = idleStartRef.current ? now - idleStartRef.current : 0
      const payload = {
        participantId: Number(participantId),
        collectionId: selectedCollection.id,
        imageId: currentImage.id,
        maxLevel,
        furthestVisitedLevel: imageState.furthestVisitedLevel,
        mostRealisticLevel: imageState.mostRealisticLevel,
        favoriteLevel: imageState.favoriteLevel,
        gradingMs: (accumulatedMsRef.current[imageKey] ?? 0) + elapsed,
        idleMs: (accumulatedIdleMsRef.current[imageKey] ?? 0) + idleOpen,
        maxZoomScale: peakZoomRef.current[imageKey]?.scale ?? null,
        maxZoomPct: peakZoomRef.current[imageKey]?.pct ?? null,
        // In re-rank mode the server adds this time to the existing total and
        // flags the row; this image was already counted in the study otherwise.
        reRank: isReRank,
      }

      fetch('/api/rankings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...participantHeaders() },
        body: JSON.stringify(payload),
        keepalive: true,
      }).catch(() => {})
    }

    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleBeforeUnload)
  }, [currentImage, selectedCollection, imageKey, maxLevel, imageState, isReRank])

  // Begin fading the toast on a click anywhere — unless that click just raised
  // a new toast (justNotifiedRef), in which case keep the new one.
  useEffect(() => {
    if (!message || toastClosing) {
      return undefined
    }

    function dismiss() {
      if (justNotifiedRef.current) {
        justNotifiedRef.current = false
        return
      }
      setToastClosing(true)
    }

    document.addEventListener('click', dismiss)
    return () => document.removeEventListener('click', dismiss)
  }, [message, toastClosing])

  // After the fade-out transition, remove the toast from the DOM.
  useEffect(() => {
    if (!toastClosing) {
      return undefined
    }
    const timer = window.setTimeout(() => {
      setMessage(null)
      setToastClosing(false)
    }, 280)
    return () => window.clearTimeout(timer)
  }, [toastClosing])

  const handleArrowSliderStep = useEffectEvent((direction) => {
    if (direction < 0) {
      updateSliderLevel(Math.max(0, imageState.currentLevel - 1))
      return
    }

    updateSliderLevel(Math.min(maxLevel, imageState.currentLevel + 1))
  })

  useEffect(() => {
    function handleKeyDown(event) {
      if (!currentImage || event.altKey || event.ctrlKey || event.metaKey) {
        return
      }

      const tagName = event.target?.tagName?.toLowerCase()
      if (tagName === 'input' || tagName === 'textarea' || tagName === 'select') {
        return
      }

      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        handleArrowSliderStep(-1)
      }

      if (event.key === 'ArrowRight') {
        event.preventDefault()
        handleArrowSliderStep(1)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [currentImage])

  useEffect(() => {
    if (!currentVariant?.url || !transformRef.current) {
      return
    }

    // #34: zoom persists across levels of the same image (for comparison) but
    // resets when a different image loads.
    const isNewImage = appliedImageKeyRef.current !== imageKey
    appliedImageKeyRef.current = imageKey
    const positionX = isNewImage ? DEFAULT_VIEWPORT.positionX : viewportTransform.positionX
    const positionY = isNewImage ? DEFAULT_VIEWPORT.positionY : viewportTransform.positionY
    const scale = isNewImage ? DEFAULT_VIEWPORT.scale : viewportTransform.scale
    transformRef.current.setTransform(positionX, positionY, scale, 0)
  }, [currentVariant?.url, imageKey, viewportTransform.positionX, viewportTransform.positionY, viewportTransform.scale])

  // Cap max zoom at 200% of the browser width (issue #32). Recompute from the
  // rendered image size and window width whenever the image or window changes.
  useEffect(() => {
    function recomputeMaxZoom() {
      const layoutWidth = stageImageRef.current?.offsetWidth
      if (!layoutWidth) {
        return
      }
      // On-screen image width = layoutWidth × scale; cap it at 2 × window width.
      setMaxZoomScale(Math.max(1, (2 * window.innerWidth) / layoutWidth))
    }
    recomputeMaxZoom()
    window.addEventListener('resize', recomputeMaxZoom)
    return () => window.removeEventListener('resize', recomputeMaxZoom)
  }, [currentVariant?.url])

  useEffect(() => {
    function preloadUrl(url) {
      if (!url) {
        return Promise.resolve()
      }

      const existingPromise = preloadPromisesRef.current.get(url)
      if (existingPromise) {
        return existingPromise
      }

      const preloadPromise = new Promise((resolve) => {
        const img = new Image()
        img.decoding = 'async'
        img.loading = 'eager'
        img.onload = () => {
          loadedImageUrlsRef.current.add(url)
          resolve()
        }
        img.onerror = () => {
          loadedImageUrlsRef.current.add(url)
          resolve()
        }
        img.src = url
      })

      preloadPromisesRef.current.set(url, preloadPromise)
      return preloadPromise
    }

    if (!currentImage || !selectedCollection) {
      return undefined
    }

    // The next playlist entry may live in a different collection, so resolve it
    // against the whole library rather than the current collection's images.
    const nextItem = playlist[position + 1]
    const nextCollection = nextItem
      ? collections.find((collection) => collection.id === nextItem.collectionId)
      : null
    const nextImage = nextCollection?.images.find((image) => image.id === nextItem?.imageId) ?? null

    // Preload current image variants first, then next image
    collectImageUrls(currentImage).forEach((url) => {
      void preloadUrl(url)
    })

    collectImageUrls(nextImage).forEach((url) => {
      void preloadUrl(url)
    })
  }, [currentImage, selectedCollection, playlist, position, collections])

  // Watch for the current variant's image to finish loading, then clear the modal
  // after a short grace period so it does not flicker out mid-decode. Only the
  // grace-period timeout assigns state; visibility itself is derived above, which
  // matters because this effect re-runs on every slider move. Assigning it here
  // instead would cost an extra render each time, and deferring the "already
  // cached" case to a frame later would flash the modal on every level change.
  useEffect(() => {
    if (!currentVariantUrl || loadedImageUrlsRef.current.has(currentVariantUrl)) {
      return undefined
    }

    let dismissed = false
    let rafId
    let timeoutId

    function tick() {
      if (dismissed) {
        return
      }

      if (loadedImageUrlsRef.current.has(currentVariantUrl)) {
        timeoutId = setTimeout(() => {
          if (!dismissed) {
            setClearedModalUrl(currentVariantUrl)
          }
        }, 200)
        return
      }

      rafId = requestAnimationFrame(tick)
    }

    rafId = requestAnimationFrame(tick)

    return () => {
      dismissed = true
      if (rafId != null) {
        cancelAnimationFrame(rafId)
      }
      if (timeoutId != null) {
        clearTimeout(timeoutId)
      }
    }
  }, [currentVariantUrl])

  function updateSliderLevel(level) {
    if (!imageKey) {
      return
    }

    setMessage(null)
    setImageStates((previousStates) => {
      const nextState = ensureImageState(previousStates[imageKey])
      return {
        ...previousStates,
        [imageKey]: {
          ...nextState,
          currentLevel: level,
          furthestVisitedLevel: Math.max(nextState.furthestVisitedLevel, level),
        },
      }
    })
  }

  // Roll the time spent on `key` since the clock last started into its running
  // total, restart the clock, and return the new total in milliseconds.
  function flushActiveGradingMs(key) {
    if (!key) {
      return 0
    }
    const elapsed = Math.max(0, Date.now() - gradingStartRef.current)
    const total = (accumulatedMsRef.current[key] ?? 0) + elapsed
    accumulatedMsRef.current[key] = total
    gradingStartRef.current = Date.now()
    return total
  }

  // Roll any open idle stretch for `key` into its running idle total and return
  // it (issue #28). Mirrors flushActiveGradingMs: if still idle, the segment
  // continues from now so later idle time keeps accruing without double-counting.
  function flushActiveIdleMs(key) {
    if (!key) {
      return 0
    }
    if (idleStartRef.current) {
      const now = Date.now()
      accumulatedIdleMsRef.current[key] = (accumulatedIdleMsRef.current[key] ?? 0) + (now - idleStartRef.current)
      idleStartRef.current = now
    }
    return accumulatedIdleMsRef.current[key] ?? 0
  }

  // Persist the ranking for the image the participant is leaving. Best-effort:
  // failures are logged but never block navigation, and the upsert on the
  // server means re-submitting the same image just overwrites the prior row.
  function submitActiveRanking() {
    const participantId = participantIdRef.current
    if (!participantId || !currentImage || !selectedCollection || !imageKey) {
      return
    }

    const payload = {
      participantId: Number(participantId),
      collectionId: selectedCollection.id,
      imageId: currentImage.id,
      maxLevel,
      furthestVisitedLevel: imageState.furthestVisitedLevel,
      mostRealisticLevel: imageState.mostRealisticLevel,
      favoriteLevel: imageState.favoriteLevel,
      gradingMs: flushActiveGradingMs(imageKey),
      idleMs: flushActiveIdleMs(imageKey),
      maxZoomScale: peakZoomRef.current[imageKey]?.scale ?? null,
      maxZoomPct: peakZoomRef.current[imageKey]?.pct ?? null,
      // In re-rank mode the server adds this session's time to the prior total
      // and marks the row re_ranked (issue #23).
      reRank: isReRank,
    }

    axios.post('/api/rankings', payload, { headers: participantHeaders() }).catch((error) => {
      console.error('Failed to submit ranking', error)
    })
  }

  // Save a revision made in re-rank mode and return to the rankings list. A
  // decision is already present (the image was ranked before), so there is no
  // exploration gate here.
  function saveReRank() {
    submitActiveRanking()
    navigate('/rankings')
  }

  // Show a toast message. Mark the raising click so the dismiss listener won't
  // close this fresh toast; the flag is cleared on the next tick.
  function notify(severity, text) {
    justNotifiedRef.current = true
    window.setTimeout(() => {
      justNotifiedRef.current = false
    }, 0)
    setToastClosing(false)
    setMessage({ severity, text })
  }

  // Advance to the next image in the playlist. Gated on enough exploration and
  // a decision being made.
  function goNext() {
    if (!currentImage || !selectedCollection) {
      return
    }

    // #35/#36: only require the slider to have moved at least one step; a
    // favorite/realistic selection is no longer required to advance.
    if (!hasExploredEnough(imageState, maxLevel)) {
      notify('error', t('study.exploreMore'))
      return
    }

    submitActiveRanking()
    setMessage(null)

    if (position < playlist.length - 1) {
      setPosition(position + 1)
    }
  }

  // Step back to the previous image in the playlist. No exploration gate going
  // back.
  function goPrev() {
    if (!canGoBack) {
      return
    }

    submitActiveRanking()
    setMessage(null)
    setPosition(position - 1)
  }

  function finishStudy() {
    // Persist the image currently on screen, mark the session complete (so it's
    // no longer a partial submission), then show the completion screen.
    submitActiveRanking()
    const participantId = participantIdRef.current
    if (participantId) {
      const options = { headers: participantHeaders() }
      axios.post(`/api/participants/${participantId}/complete`, null, options).catch((error) => {
        console.error('Failed to mark study complete', error)
      })
    }
    setIsFinished(true)
  }

  // "I have more time": build a fresh playlist of images the participant hasn't
  // ranked yet, sized to the extra minutes they asked for, and drop them back
  // into the study. If nothing is left, say so instead.
  async function addMoreTime() {
    setAddingMore(true)
    try {
      const [statsResponse, countsResponse] = await Promise.all([
        axios.get('/api/stats/median-grading-ms').catch(() => null),
        axios.get('/api/stats/collection-counts').catch(() => null),
      ])
      const gradingMs = statsResponse?.data?.medianMs || DEFAULT_GRADING_MS

      const excludeKeys = new Set()
      for (const [key, state] of Object.entries(imageStates)) {
        const resolved = ensureImageState(state)
        if (resolved.mostRealisticLevel != null || resolved.favoriteLevel != null) {
          excludeKeys.add(key)
        }
      }

      const nextPlaylist = buildPlaylist({
        collections,
        budgetSeconds: moreMinutes * 60,
        secondsPerImage: gradingMs / 1000,
        excludeKeys,
        collectionCounts: countsResponse?.data?.counts ?? {},
      })

      if (nextPlaylist.length === 0) {
        setNoMoreImages(true)
        return
      }

      setPlaylist(nextPlaylist)
      setStudyPlaylist(nextPlaylist)
      setPosition(0)
      setStudyPosition(0)
      setIsFinished(false)
    } finally {
      setAddingMore(false)
    }
  }

  // Save progress for the current image, then go edit demographics. On save the
  // demographics page returns the participant to the study at this position.
  function editDemographics() {
    submitActiveRanking()
    navigate('/demographics?edit=1')
  }

  function setSelection(selectionType) {
    if (!currentImage || !imageKey) {
      return
    }

    if (!hasExploredEnough(imageState, maxLevel)) {
      notify('error', t('study.exploreMore'))
      return
    }

    setImageStates((previousStates) => {
      const nextState = ensureImageState(previousStates[imageKey])
      return {
        ...previousStates,
        [imageKey]: {
          ...nextState,
          [selectionType]: imageState.currentLevel,
        },
      }
    })

    notify(
      'success',
      selectionType === 'mostRealisticLevel'
        ? `Most realistic image set to ${currentVariant?.shortLabel ?? 'the current level'}.`
        : `Favorite image set to ${currentVariant?.shortLabel ?? 'the current level'}.`,
    )
  }


  if (isFinished) {
    return (
      <main className="app-shell">
        <section className="completion-panel">
          <p className="eyebrow">{t('done.eyebrow')}</p>
          <h1 className="completion-title">{t('done.title')}</h1>
          <p className="completion-copy">
            {/* Counted separately because a language may need a different sentence
                for one image than for many, which a plural suffix cannot express. */}
            {totalRankedCount > 0
              ? t(totalRankedCount === 1 ? 'done.recordedOne' : 'done.recordedMany', {
                  count: totalRankedCount,
                })
              : t('done.recordedNone')}{' '}
            {t('done.thanks')}
          </p>

          {totalRankedCount > 0 ? (
            <div className="completion-review-block">
              <Button variant="outlined" onClick={() => navigate('/rankings')}>
                {t('done.reviewRanked')}
              </Button>
            </div>
          ) : null}

          {noMoreImages ? (
            <p className="completion-copy completion-muted">{t('done.noneLeft')}</p>
          ) : (
            <div className="more-time-block">
              <p className="completion-copy">{t('done.moreTimePrompt')}</p>
              <div className="more-time-control">
                <span id="more-time-label" className="more-time-label">
                  {t(moreMinutes === 1 ? 'done.moreMinuteOne' : 'done.moreMinuteMany', {
                    count: moreMinutes,
                  })}
                </span>
                <Slider
                  aria-labelledby="more-time-label"
                  value={moreMinutes}
                  onChange={(_, value) => setMoreMinutes(Array.isArray(value) ? value[0] : value)}
                  min={1}
                  max={30}
                  step={1}
                  valueLabelDisplay="auto"
                  valueLabelFormat={(value) => t('done.minutesShort', { value })}
                  disabled={addingMore}
                />
              </div>
              <Button variant="contained" onClick={addMoreTime} disabled={addingMore}>
                {addingMore ? t('done.loadingMore') : t('done.reviewMore')}
              </Button>
            </div>
          )}

          <div className="completion-optin-block">
            <ContactPrefs
              participantId={participantIdRef.current}
              initialResults={contactPrefs.results}
              initialFutureStudies={contactPrefs.futureStudies}
              initialEmail={contactPrefs.email}
            />
          </div>

          <ShareStudy
            className="completion-share"
            title={t('done.shareTitle')}
            blurb={t('done.shareBlurb')}
          />

          <p className="completion-copy completion-muted">{t('done.closeTab')}</p>
          <a className="completion-home-link" href="/">
            {t('done.returnHome')}
          </a>
        </section>
      </main>
    )
  }

  return (
    <main className="study-shell">
      <header className="study-topbar">
        <span className="study-brand">{t('study.topbar.title')}</span>

        <span className="study-center">
          {loading || loadError || !currentImage
            ? ''
            : isReRank
              ? t('study.topbar.reranking', {
                  collection: selectedCollection.label,
                  image: currentImage.label,
                })
              : t('study.topbar.progress', {
                  collection: selectedCollection.label,
                  position: position + 1,
                  total: totalImageCount,
                  image: currentImage.label,
                })}
        </span>

        <div className="study-zoom">
          {isReRank ? (
            <Button size="small" variant="outlined" onClick={() => navigate('/rankings')}>
              {t('study.topbar.rankings')}
            </Button>
          ) : (
            <>
              <Button
                size="small"
                variant="outlined"
                className="study-help"
                aria-label={t('study.topbar.help')}
                title={t('study.topbar.help')}
                onClick={() => setRunTour(true)}
              >
                ?
              </Button>
              <Button size="small" variant="outlined" onClick={() => navigate('/rankings')}>
                {t('study.topbar.rankings')}
              </Button>
              <Button size="small" variant="outlined" className="study-edit-demographics" onClick={editDemographics}>
                {t('study.topbar.editDemographics')}
              </Button>
            </>
          )}
          <ImageInfoButton image={currentImage} collectionLabel={selectedCollection?.label} />
          <Button size="small" variant="outlined" onClick={() => transformRef.current?.zoomOut()}>
            {t('study.topbar.zoomOut')}
          </Button>
          <Button size="small" variant="outlined" data-tour="zoom" onClick={() => transformRef.current?.zoomIn()}>
            {t('study.topbar.zoomIn')}
          </Button>
          <Button
            size="small"
            variant="contained"
            onClick={() => {
              transformRef.current?.resetTransform(0)
              setViewportTransform(DEFAULT_VIEWPORT)
            }}
          >
            {t('study.topbar.resetView')}
          </Button>
          <LanguageSwitcher variant="dark" />
        </div>
      </header>

      {loading ? (
        <div className="study-status">
          <CircularProgress size={32} />
          <span>{t('study.loadingLibrary')}</span>
        </div>
      ) : null}

      {loadError ? (
        <div className="study-status">
          <Alert severity="error">{loadError}</Alert>
        </div>
      ) : null}

      {!loading && !loadError && currentImage ? (
        <section className="study-stage">
          {showLoadingModal ? (
            <div className="image-loading-overlay" role="dialog" aria-modal="true" aria-label="Loading image">
              <div className="loading-modal">
                <h2 className="loading-modal-title">{t('study.loading.title')}</h2>
                <p className="loading-modal-image">{currentImage?.label} — {currentVariant?.shortLabel}</p>
                <CircularProgress size={36} />
              </div>
            </div>
          ) : null}

          <TransformWrapper
            ref={transformRef}
            initialScale={DEFAULT_VIEWPORT.scale}
            minScale={1}
            maxScale={maxZoomScale}
            centerOnInit
            limitToBounds={false}
            wheel={{ step: 0.12 }}
            doubleClick={{ step: 1.4 }}
            onTransformed={(_, state) => {
              // Record the peak zoom reached for this image (issue #33): both the
              // raw scale and the on-screen width as a % of the browser width.
              if (imageKey) {
                const layoutWidth = stageImageRef.current?.offsetWidth || 0
                const pct = layoutWidth ? (layoutWidth * state.scale) / window.innerWidth * 100 : 0
                const previousPeak = peakZoomRef.current[imageKey] || { scale: 0, pct: 0 }
                peakZoomRef.current[imageKey] = {
                  scale: Math.max(previousPeak.scale, state.scale),
                  pct: Math.max(previousPeak.pct, pct),
                }
              }
              setViewportTransform((previousTransform) => {
                if (
                  previousTransform.scale === state.scale
                  && previousTransform.positionX === state.positionX
                  && previousTransform.positionY === state.positionY
                ) {
                  return previousTransform
                }

                return {
                  scale: state.scale,
                  positionX: state.positionX,
                  positionY: state.positionY,
                }
              })
            }}
          >
            <TransformComponent wrapperClass="transform-wrapper" contentClass="transform-content">
              <img
                ref={stageImageRef}
                className="stage-image"
                src={currentVariant?.url}
                alt={`${currentImage.label} at ${currentVariant?.shortLabel ?? 'original'} processing`}
              />
            </TransformComponent>
          </TransformWrapper>
        </section>
      ) : null}

      {!loading && !loadError && currentImage ? (
        <footer className="study-bottombar">
          {canGoBack ? (
            <Button className="study-nav" size="small" variant="outlined" onClick={goPrev}>
              {t('study.previous')}
            </Button>
          ) : null}

          <span className="study-slider-label">{t('study.slider.unprocessed')}</span>

          <div className="slider-with-markers study-slider" data-tour="slider">
            {imageState.mostRealisticLevel != null ? (
              <span
                className="slider-marker slider-marker-realism"
                style={{
                  left: `${levelPercent(imageState.mostRealisticLevel, maxLevel)}%`,
                  borderTopColor: theme.palette.primary.main,
                }}
                aria-label={t('study.marker.realisticAt', { level: imageState.mostRealisticLevel })}
              />
            ) : null}

            <Slider
              min={0}
              max={maxLevel}
              step={1}
              value={imageState.currentLevel}
              onChange={(_, value) => updateSliderLevel(Array.isArray(value) ? value[0] : value)}
              aria-label={t('study.slider.aria')}
            />

            {imageState.favoriteLevel != null ? (
              <span
                className="slider-marker slider-marker-favorite"
                style={{
                  left: `${levelPercent(imageState.favoriteLevel, maxLevel)}%`,
                  borderBottomColor: theme.palette.secondary.main,
                }}
                aria-label={t('study.marker.favoriteAt', { level: imageState.favoriteLevel })}
              />
            ) : null}
          </div>

          <span className="study-slider-label">{t('study.slider.heavilyProcessed')}</span>

          <Button className="study-pick" data-tour="pick-realistic" variant="contained" onClick={() => setSelection('mostRealisticLevel')}>
            {t('study.pickMostRealistic')}
          </Button>

          <Button className="study-pick" data-tour="pick-favorite" variant="contained" color="secondary" onClick={() => setSelection('favoriteLevel')}>
            {t('study.pickFavorite')}
          </Button>

          {isReRank ? (
            <Button className="study-nav" variant="contained" color="success" onClick={saveReRank}>
              {t('study.saveChanges')}
            </Button>
          ) : (
            <>
              {!isLastImageOverall ? (
                <Button className="study-nav" data-tour="next" variant="outlined" onClick={goNext}>
                  {t('study.nextImage')}
                </Button>
              ) : null}

              {/* Let participants stop whenever they want, not only once every
                  image is graded (issue #39). */}
              <Button className="study-nav" variant="contained" color="success" onClick={finishStudy}>
                {t('study.finish')}
              </Button>
            </>
          )}
        </footer>
      ) : null}

      {message ? (
        <div className={`study-toast${toastClosing ? ' study-toast-closing' : ''}`} role="status">
          <Alert severity={message.severity} variant="filled">{message.text}</Alert>
        </div>
      ) : null}

      {!loading && !loadError && currentImage && !isReRank ? (
        <StudyTour run={runTour} steps={tourSteps} onClose={closeTour} />
      ) : null}
    </main>
  )
}

export default App
