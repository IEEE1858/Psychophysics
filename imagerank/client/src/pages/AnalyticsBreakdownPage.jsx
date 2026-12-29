import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import axios from 'axios'
import Alert from '@mui/material/Alert'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import { authHeader, useAdminAuth } from '../lib/adminAuth'
import {
  DEMOGRAPHIC_DIMENSIONS,
  baseLayout,
  collectionColor,
  emptyFilterOptions,
  formatStat,
  groupColor,
  useAnalyticsFilters,
} from '../lib/analytics'
import SignificanceSummary from '../components/SignificanceSummary'
import { AnalyticsFilterBar } from '../components/AnalyticsFilters'
import AdminLogin from '../components/AdminLogin'
import ImageStatsTable from '../components/ImageStatsTable'
import PlotlyChart from '../components/PlotlyChart'
import './pages.css'

// One demographic dimension (age, gender, lighting, display, country, imaging
// expertise, color blindness, vision degradation), broken into its distinct
// values — the single-variable generalization of the "Expert vs. layperson"
// section on the main analytics page. A second dimension for cross-tab
// comparison is a planned follow-up (issue: demographic breakdown pages).

function StatCard({ label, value, sub }) {
  return (
    <div className="analytics-stat-card">
      <span className="analytics-stat-value">{value}</span>
      <span className="analytics-stat-label">{label}</span>
      {sub ? <span className="analytics-stat-sub">{sub}</span> : null}
    </div>
  )
}

// One min/max/mean/std row for a group's favorite or realism selections
// within a single collection.
function StatRow({ label, stats }) {
  return (
    <tr>
      <td className="admin-image-name">{label}</td>
      <td className="admin-num">{stats?.n ?? 0}</td>
      <td className="admin-num">{formatStat(stats?.min, 0)}</td>
      <td className="admin-num">{formatStat(stats?.max, 0)}</td>
      <td className="admin-num">{formatStat(stats?.mean)}</td>
      <td className="admin-num">{formatStat(stats?.std)}</td>
    </tr>
  )
}

function BreakdownView({ dimensionSlug, dimensionLabel, onSignOut }) {
  const navigate = useNavigate()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [loadedKey, setLoadedKey] = useState(null)
  const { filters, setFilters, queryParams, paramsKey, hasActiveFilters } = useAnalyticsFilters()

  const requestKey = `${dimensionSlug}:${paramsKey}`
  const refreshing = loadedKey !== requestKey

  useEffect(() => {
    let active = true
    axios
      .get(`/api/admin/analytics/breakdown/${dimensionSlug}`, { headers: authHeader(), params: queryParams })
      .then((response) => {
        if (active) {
          setData(response.data)
          setError('')
        }
      })
      .catch((requestError) => {
        if (!active) {
          return
        }
        if (requestError.response?.status === 401) {
          onSignOut()
        }
        setError('Failed to load this breakdown.')
      })
      .finally(() => {
        if (active) {
          setLoadedKey(requestKey)
        }
      })
    return () => {
      active = false
    }
  }, [dimensionSlug, onSignOut, queryParams, requestKey])

  const filterOptions = useMemo(() => data?.filterOptions ?? emptyFilterOptions(), [data])
  const groups = useMemo(() => data?.breakdown?.groups ?? [], [data])

  // One small box plot per collection (Sharpness, HDR), each with one trace
  // per group value (e.g. Female / Male / Non-binary for gender) so the
  // groups sit side by side within that collection (boxmode = 'group'). The
  // set of collections is read off the first group since every group always
  // carries the same fixed COLLECTIONS list from the server, just with
  // different (possibly empty) data.
  const collectionMeta = useMemo(
    () => (groups[0]?.collections ?? []).map((collection) => ({ id: collection.id, label: collection.label })),
    [groups],
  )

  const collectionBoxCharts = useMemo(
    () =>
      collectionMeta.map(({ id, label }) => ({
        id,
        label,
        data: groups.map((group, index) => {
          const collection = group.collections.find((entry) => entry.id === id)
          const x = []
          const y = []
          collection?.favoriteLevels.forEach((level) => {
            x.push('Favorite')
            y.push(level)
          })
          collection?.realismLevels.forEach((level) => {
            x.push('Realism')
            y.push(level)
          })
          return {
            type: 'box',
            name: group.label,
            x,
            y,
            marker: { color: groupColor(group.key, index) },
            boxmean: 'sd',
            boxpoints: 'outliers',
          }
        }),
      })),
    [collectionMeta, groups],
  )

  const collectionBoxLayout = useMemo(
    () =>
      baseLayout({
        boxmode: 'group',
        showlegend: true,
        legend: { orientation: 'h', y: 1.16, x: 0 },
        yaxis: { title: { text: 'Selected level' }, zeroline: false },
        xaxis: { title: { text: 'Selection' }, automargin: true },
        margin: { l: 48, r: 12, t: 32, b: 44 },
      }),
    [],
  )

  // One scatter per collection, each a mean-realism-vs-mean-favorite plot
  // with one trace per group value, colored to match the box plot above.
  // customdata carries the route target for the click handler.
  const collectionScatterCharts = useMemo(
    () =>
      collectionMeta.map(({ id, label }) => ({
        id,
        label,
        data: groups.map((group, index) => {
          const points = group.images.filter(
            (image) =>
              image.collectionId === id && image.meanRealismFrac != null && image.meanFavoriteFrac != null,
          )
          return {
            type: 'scatter',
            mode: 'markers',
            name: group.label,
            x: points.map((image) => image.meanRealismFrac * 100),
            y: points.map((image) => image.meanFavoriteFrac * 100),
            customdata: points.map((image) => [image.collectionId, image.imageId, image.n]),
            text: points.map((image) => image.imageId),
            hovertemplate:
              '<b>%{text}</b><br>Realism %{x:.0f}%<br>Favorite %{y:.0f}%<br>n = %{customdata[2]}<extra></extra>',
            marker: { color: groupColor(group.key, index), size: 10, opacity: 0.8 },
          }
        }),
      })),
    [collectionMeta, groups],
  )

  const collectionScatterLayout = useMemo(
    () =>
      baseLayout({
        showlegend: true,
        legend: { orientation: 'h', y: 1.16, x: 0 },
        xaxis: { title: { text: 'Mean realism (% of max)' }, range: [-5, 105], zeroline: false },
        yaxis: { title: { text: 'Mean favorite (% of max)' }, range: [-5, 105], zeroline: false },
        margin: { l: 48, r: 12, t: 32, b: 44 },
      }),
    [],
  )

  const handleScatterClick = useCallback(
    (point) => {
      const target = point?.customdata
      if (Array.isArray(target) && target[0] && target[1]) {
        navigate(`/admin/images/${encodeURIComponent(target[0])}/${encodeURIComponent(target[1])}`)
      }
    },
    [navigate],
  )

  // Age-only: every ranking plotted individually (age on x, selected level on
  // y) rather than bucketed into the age ranges the rest of this page uses —
  // a bucket can hide a finer-grained trend within it. One plot per
  // collection × selection, in the order asked for: HDR then Sharpening.
  const ageScatterCollections = useMemo(() => data?.breakdown?.ageScatter ?? [], [data])

  // Best-fit trendline (linear/polynomial/exponential, chosen server-side by
  // R²) drawn as a solid line over each scatter, plus a caption naming the
  // model and its R².
  const buildAgeChart = useCallback((key, title, points, selectionKey, color, trend) => {
    const data = [
      {
        type: 'scatter',
        mode: 'markers',
        x: points.map((point) => point.age),
        y: points.map((point) => point[selectionKey]),
        marker: { color, size: 8, opacity: 0.6 },
      },
    ]
    if (trend) {
      data.push({
        type: 'scatter',
        mode: 'lines',
        x: trend.curve.map((point) => point.x),
        y: trend.curve.map((point) => point.y),
        line: { color: '#1d3557', width: 2.5 },
        hoverinfo: 'skip',
      })
    }
    return { key, title, data, trend }
  }, [])

  const ageScatterCharts = useMemo(() => {
    const byId = new Map(ageScatterCollections.map((collection) => [collection.id, collection]))
    return ['hdr', 'sharpness'].flatMap((id) => {
      const collection = byId.get(id)
      if (!collection) {
        return []
      }
      const color = collectionColor(id)
      const favoritePoints = collection.points.filter((point) => point.favorite != null)
      const realismPoints = collection.points.filter((point) => point.realism != null)
      return [
        buildAgeChart(`${id}-favorite`, `${collection.label} Favorite`, favoritePoints, 'favorite', color, collection.favoriteTrend),
        buildAgeChart(`${id}-realism`, `${collection.label} Most Realistic`, realismPoints, 'realism', color, collection.realismTrend),
      ]
    })
  }, [ageScatterCollections, buildAgeChart])

  const ageScatterLayout = useMemo(
    () =>
      baseLayout({
        showlegend: false,
        xaxis: { title: { text: 'Subject age (years)' }, zeroline: false },
        yaxis: { title: { text: 'Selected processing level' }, dtick: 1, rangemode: 'tozero' },
        margin: { l: 48, r: 12, t: 12, b: 44 },
      }),
    [],
  )

  // Every other dimension's version of the same idea: one scatter + best-fit
  // line per group (colored to match the box plot above), so e.g. the gender
  // page can show whether the age trend differs between Female/Male/Non-binary.
  // Skipped on the age page itself, which already has its own un-grouped
  // version above (grouping these by age bucket would just refit each line to
  // a narrow age slice).
  const groupAgeTrendCharts = useMemo(() => {
    if (dimensionSlug === 'age') {
      return []
    }
    return ['hdr', 'sharpness'].flatMap((id) => {
      const meta = collectionMeta.find((entry) => entry.id === id)
      if (!meta) {
        return []
      }
      return ['favorite', 'realism'].map((selection) => {
        const pointsKey = selection === 'favorite' ? 'favoriteAgePoints' : 'realismAgePoints'
        const trendKey = selection === 'favorite' ? 'favoriteTrend' : 'realismTrend'
        const data = []
        const trends = []
        groups.forEach((group, index) => {
          const collection = group.collections.find((entry) => entry.id === id)
          const color = groupColor(group.key, index)
          const points = collection?.[pointsKey] ?? []
          if (points.length > 0) {
            data.push({
              type: 'scatter',
              mode: 'markers',
              name: group.label,
              x: points.map((point) => point.x),
              y: points.map((point) => point.y),
              marker: { color, size: 7, opacity: 0.55 },
              legendgroup: group.key,
            })
          }
          const trend = collection?.[trendKey]
          if (trend) {
            data.push({
              type: 'scatter',
              mode: 'lines',
              name: `${group.label} fit`,
              x: trend.curve.map((point) => point.x),
              y: trend.curve.map((point) => point.y),
              line: { color, width: 2.5 },
              legendgroup: group.key,
              showlegend: false,
              hoverinfo: 'skip',
            })
            trends.push({ key: group.key, label: group.label, color, ...trend })
          }
        })
        return {
          key: `${id}-${selection}`,
          title: `${meta.label} ${selection === 'favorite' ? 'Favorite' : 'Most Realistic'}`,
          data,
          trends,
        }
      })
    })
  }, [dimensionSlug, collectionMeta, groups])

  // The custom legend's minimum column width, sized to this page's own
  // longest group label rather than one fixed value for every dimension —
  // short labels (gender's "Female"/"Male"/"Non-binary") pack several per
  // row instead of each being forced into a needlessly wide column that only
  // fits one per row, while a dimension with long labels (country, vision
  // degradation) still gets enough room to avoid truncating unnecessarily.
  const legendColumnMinPx = useMemo(() => {
    const longest = Math.max(0, ...groups.map((group) => group.label.length))
    return Math.min(260, Math.max(70, longest * 6.5 + 24))
  }, [groups])

  // Plotly's own legend (used everywhere else on this page) wraps
  // unpredictably once a dimension has many long group names (country's 8),
  // landing anywhere from one overflowing scrollable column to ragged rows
  // depending on the card's rendered width. A plain HTML legend rendered
  // above the chart (built from `chart.trends` below, CSS grid, fixed at 4
  // columns) sidesteps that entirely, so the Plotly legend is just off here.
  const groupAgeTrendLayout = useMemo(
    () =>
      baseLayout({
        showlegend: false,
        xaxis: { title: { text: 'Subject age (years)' }, zeroline: false },
        yaxis: { title: { text: 'Selected processing level' }, dtick: 1, rangemode: 'tozero' },
        margin: { l: 48, r: 12, t: 12, b: 44 },
      }),
    [],
  )

  // One histogram card per collection × group combination, each a single
  // trace — never overlaid or grouped with another group's bars. Group sample
  // sizes can differ a lot (e.g. 15 Female vs. 2 Non-binary participants), so
  // stacking their raw counts on shared axes would visually overstate the
  // smaller group; keeping each its own small-multiple with its own n avoids
  // that without trying to normalize (which trades one distortion for another).
  const histCharts = useMemo(
    () =>
      collectionMeta.flatMap(({ id, label }) =>
        groups.map((group, index) => {
          const collection = group.collections.find((entry) => entry.id === id)
          const color = groupColor(group.key, index)
          const favoriteLevels = collection?.favoriteLevels ?? []
          const realismLevels = collection?.realismLevels ?? []
          return {
            key: `${id}-${group.key}`,
            title: `${label} · ${group.label} (n=${group.n})`,
            color,
            favorite: [{ type: 'histogram', x: favoriteLevels, marker: { color } }],
            favoriteMean: collection?.favorite?.mean,
            realism: [{ type: 'histogram', x: realismLevels, marker: { color } }],
            realismMean: collection?.realism?.mean,
          }
        }),
      ),
    [collectionMeta, groups],
  )

  const histBaseLayout = useMemo(
    () =>
      baseLayout({
        bargap: 0.12,
        showlegend: false,
        xaxis: { title: { text: 'Selected level' }, dtick: 1 },
        yaxis: { title: { text: 'Count' } },
        margin: { l: 48, r: 12, t: 28, b: 44 },
      }),
    [],
  )

  // Dashed vertical line + label at the mean, same idea as the box plots'
  // boxmean overlay, so each small-multiple histogram shows its own average
  // directly rather than only in the summary table below.
  const histLayoutFor = useCallback(
    (mean, color) => {
      if (mean == null) {
        return histBaseLayout
      }
      return {
        ...histBaseLayout,
        shapes: [
          { type: 'line', x0: mean, x1: mean, y0: 0, y1: 1, yref: 'paper', line: { color, width: 2, dash: 'dash' } },
        ],
        annotations: [
          {
            x: mean,
            y: 1,
            yref: 'paper',
            yanchor: 'bottom',
            text: `Mean L${mean.toFixed(1)}`,
            showarrow: false,
            font: { color, size: 10 },
          },
        ],
      }
    },
    [histBaseLayout],
  )

  if (!data && !error) {
    return (
      <div className="home-status">
        <CircularProgress size={28} />
        <span>Loading…</span>
      </div>
    )
  }

  return (
    <>
      {error ? <Alert severity="error">{error}</Alert> : null}

      {data ? (
        <>
          <AnalyticsFilterBar
            filters={filters}
            setFilters={setFilters}
            filterOptions={filterOptions}
            refreshing={refreshing}
            hasActiveFilters={hasActiveFilters}
            dimensionKey={dimensionSlug}
          />

          <div className="analytics-cards">
            <StatCard
              label="Subjects"
              value={hasActiveFilters ? data.participants.filtered : data.participants.total}
              sub={hasActiveFilters ? `of ${data.participants.total} total` : `${data.participants.completed} completed`}
            />
            {groups.map((group) => (
              <StatCard key={group.key} label={group.label} value={group.n} sub="participants" />
            ))}
          </div>

          <SignificanceSummary significance={data.breakdown.significance} dimensionLabel={dimensionLabel} />

          <section className="analytics-section">
            <h2 className="admin-detail-subtitle">Distribution of selected levels, by {dimensionLabel.toLowerCase()}</h2>
            <div className="analytics-histogram-grid">
              {collectionBoxCharts.map((chart) => (
                <div key={chart.id} className="analytics-plot-card">
                  <h3 className="analytics-plot-title">{chart.label}</h3>
                  {chart.data.some((trace) => trace.y.length > 0) ? (
                    <PlotlyChart data={chart.data} layout={collectionBoxLayout} style={{ height: 360 }} />
                  ) : (
                    <Alert severity="info">No ranking data for this filter.</Alert>
                  )}
                </div>
              ))}
            </div>
          </section>

          {dimensionSlug === 'age' && ageScatterCharts.length > 0 ? (
            <section className="analytics-section">
              <h2 className="admin-detail-subtitle">Selected level vs. age</h2>
              <p className="home-lead analytics-hint">
                Every ranking plotted individually — age on the x-axis, selected processing level on
                the y-axis — instead of bucketed into the age ranges above, so a trend within a range
                isn&apos;t hidden by the bucketing. The line is whichever of a linear, polynomial, or
                exponential fit explains the data best (highest R²).
              </p>
              <div className="analytics-histogram-grid">
                {ageScatterCharts.map((chart) => (
                  <div key={chart.key} className="analytics-plot-card">
                    <h3 className="analytics-plot-title">{chart.title}</h3>
                    {chart.data[0].x.length > 0 ? (
                      <>
                        <PlotlyChart data={chart.data} layout={ageScatterLayout} style={{ height: 300 }} />
                        {chart.trend ? (
                          <p className="analytics-trend-caption">
                            Best fit: {chart.trend.model} (R² = {chart.trend.r2.toFixed(3)}) &mdash; {chart.trend.equation}
                          </p>
                        ) : null}
                      </>
                    ) : (
                      <Alert severity="info">No ranking data for this filter.</Alert>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {dimensionSlug !== 'age' && groupAgeTrendCharts.length > 0 ? (
            <section className="analytics-section">
              <h2 className="admin-detail-subtitle">Selected level vs. age, by {dimensionLabel.toLowerCase()}</h2>
              <p className="home-lead analytics-hint">
                Every ranking plotted individually — age on the x-axis, selected processing level on
                the y-axis — split by {dimensionLabel.toLowerCase()}, each with its own best-fit line
                (whichever of linear, polynomial, or exponential explains that group&apos;s data best,
                by R²).
              </p>
              <div className="analytics-histogram-grid">
                {groupAgeTrendCharts.map((chart) => (
                  <div key={chart.key} className="analytics-plot-card">
                    <h3 className="analytics-plot-title">{chart.title}</h3>
                    {chart.data.length > 0 ? (
                      <>
                        {chart.trends.length > 0 ? (
                          <div
                            className="analytics-age-legend"
                            style={{ '--legend-col-min': `${legendColumnMinPx}px` }}
                          >
                            {chart.trends.map((trend) => (
                              <span key={trend.key} className="analytics-age-legend-item">
                                <span className="analytics-age-legend-dot" style={{ background: trend.color }} />
                                {trend.label}
                              </span>
                            ))}
                          </div>
                        ) : null}
                        <PlotlyChart data={chart.data} layout={groupAgeTrendLayout} style={{ height: 320 }} />
                        <ul className="analytics-trend-list">
                          {chart.trends.map((trend) => (
                            <li key={trend.key} style={{ color: trend.color }}>
                              <strong>{trend.label}:</strong> {trend.model} (R² = {trend.r2.toFixed(3)})
                              &mdash; {trend.equation}
                            </li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <Alert severity="info">No ranking data for this filter.</Alert>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          <section className="analytics-section">
            <h2 className="admin-detail-subtitle">Realism vs. favorite by image, by {dimensionLabel.toLowerCase()}</h2>
            <p className="home-lead analytics-hint">
              Each point is one image, positioned by its mean selected level (as a percentage of that
              image&apos;s maximum processing). Click a point to open its detail page.
            </p>
            <div className="analytics-histogram-grid">
              {collectionScatterCharts.map((chart) => (
                <div key={chart.id} className="analytics-plot-card">
                  <h3 className="analytics-plot-title">{chart.label}</h3>
                  {chart.data.some((trace) => trace.x.length > 0) ? (
                    <PlotlyChart
                      data={chart.data}
                      layout={collectionScatterLayout}
                      onPointClick={handleScatterClick}
                      style={{ height: 360, cursor: 'pointer' }}
                    />
                  ) : (
                    <Alert severity="info">No ranking data for this filter.</Alert>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="analytics-section">
            <h2 className="admin-detail-subtitle">Summary statistics</h2>
            {groups.length === 0 ? (
              <Alert severity="info">No {dimensionLabel.toLowerCase()} data for this filter.</Alert>
            ) : (
              <div className="admin-table-wrap">
                <table className="admin-table">
                  <thead>
                    <tr>
                      <th>{dimensionLabel} · Selection</th>
                      <th className="admin-num">n</th>
                      <th className="admin-num">Min</th>
                      <th className="admin-num">Max</th>
                      <th className="admin-num">Mean</th>
                      <th className="admin-num">Std dev</th>
                    </tr>
                  </thead>
                  <tbody>
                    {groups.map((group) =>
                      group.collections.map((collection) => [
                        <StatRow
                          key={`${group.key}-${collection.id}-q`}
                          label={`${group.label} · ${collection.label} · Favorite`}
                          stats={collection.favorite}
                        />,
                        <StatRow
                          key={`${group.key}-${collection.id}-r`}
                          label={`${group.label} · ${collection.label} · Most realistic`}
                          stats={collection.realism}
                        />,
                      ]),
                    )}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="analytics-section">
            <h2 className="admin-detail-subtitle">Histograms by selection, by {dimensionLabel.toLowerCase()}</h2>
            <p className="home-lead analytics-hint">
              Each group gets its own histogram, not overlaid with the others — group sample sizes
              (shown as n) often differ enough that stacking raw counts on shared axes would be
              misleading.
            </p>
            <p className="home-lead analytics-hint">Favorite image level.</p>
            <div className="analytics-histogram-grid">
              {histCharts.map((chart) => (
                <div key={`${chart.key}-favorite`} className="analytics-plot-card">
                  <h3 className="analytics-plot-title">{chart.title}</h3>
                  {chart.favorite[0].x.length > 0 ? (
                    <PlotlyChart
                      data={chart.favorite}
                      layout={histLayoutFor(chart.favoriteMean, chart.color)}
                      style={{ height: 260 }}
                    />
                  ) : (
                    <Alert severity="info">No ranking data for this filter.</Alert>
                  )}
                </div>
              ))}
            </div>
            <p className="home-lead analytics-hint">Most realistic level.</p>
            <div className="analytics-histogram-grid">
              {histCharts.map((chart) => (
                <div key={`${chart.key}-realism`} className="analytics-plot-card">
                  <h3 className="analytics-plot-title">{chart.title}</h3>
                  {chart.realism[0].x.length > 0 ? (
                    <PlotlyChart
                      data={chart.realism}
                      layout={histLayoutFor(chart.realismMean, chart.color)}
                      style={{ height: 260 }}
                    />
                  ) : (
                    <Alert severity="info">No ranking data for this filter.</Alert>
                  )}
                </div>
              ))}
            </div>
          </section>

          <section className="analytics-section">
            <h2 className="admin-detail-subtitle">Every image, by mean selected level, by {dimensionLabel.toLowerCase()}</h2>
            {groups.map((group) => (
              <div key={group.key}>
                <h3 className="analytics-plot-title">{group.label}</h3>
                <p className="home-lead analytics-table-lead">
                  {group.images.length} image{group.images.length === 1 ? '' : 's'} with at least one ranking.
                  Click a column heading to sort, or an image name for its full detail page.
                </p>
                <ImageStatsTable images={group.images} />
              </div>
            ))}
          </section>

          <p className="analytics-generated">Generated {new Date(data.generatedAt).toLocaleString()}</p>
        </>
      ) : null}
    </>
  )
}

function AnalyticsBreakdownPage() {
  const { dimension } = useParams()
  const { authed, checking, signIn, signOut } = useAdminAuth()
  const config = DEMOGRAPHIC_DIMENSIONS.find((entry) => entry.slug === dimension)

  if (checking) {
    return (
      <main className="page-shell">
        <section className="page-panel">
          <div className="home-status">
            <CircularProgress size={28} />
            <span>Loading…</span>
          </div>
        </section>
      </main>
    )
  }

  if (!authed) {
    return <AdminLogin onAuthenticated={signIn} />
  }

  if (!config) {
    return (
      <main className="page-shell">
        <section className="page-panel">
          <Alert severity="error">Unknown demographic breakdown &quot;{dimension}&quot;.</Alert>
          <Button component={Link} to="/admin/analytics" variant="outlined" size="small" sx={{ mt: 2 }}>
            Back to analytics
          </Button>
        </section>
      </main>
    )
  }

  return (
    <main className="page-shell">
      <section className="page-panel">
        <header className="preview-header admin-header">
          <div>
            <p className="eyebrow">Admin · Analytics</p>
            <h1>{config.label}</h1>
          </div>
          <div className="admin-header-actions">
            <Button component={Link} to="/admin/analytics" variant="outlined" size="small">
              Analytics
            </Button>
            <Button component={Link} to="/admin" variant="outlined" size="small">
              Submissions
            </Button>
            <Button component={Link} to="/" variant="outlined" size="small">
              Home
            </Button>
            <Button onClick={signOut} variant="text" size="small">
              Sign out
            </Button>
          </div>
        </header>

        <BreakdownView dimensionSlug={config.slug} dimensionLabel={config.label} onSignOut={signOut} />
      </section>
    </main>
  )
}

export default AnalyticsBreakdownPage
