// Plain-text summary of which demographic groups differ significantly
// (issue #85). The server does the testing; this only words the result.

const MEASURE_LABELS = { favorite: 'Favorite', realism: 'Most realistic' }

function formatP(p) {
  return p < 0.001 ? 'p < 0.001' : `p = ${p.toFixed(3)}`
}

function groupList(groups) {
  return groups.map((group) => `${group.label} (n=${group.n})`).join(', ')
}

function ComparisonResult({ comparison, minParticipants }) {
  const { compared, differences, excluded } = comparison

  if (compared.length < 2) {
    return (
      <p>
        Not enough participants to compare groups. At least two groups need {minParticipants} or more
        participants each.
      </p>
    )
  }

  return (
    <>
      {differences.length === 0 ? (
        <p>No statistically significant difference between: {groupList(compared)}.</p>
      ) : (
        <ul>
          {differences.map(({ high, low, p }) => (
            <li key={`${high.key}|${low.key}`}>
              <strong>{high.label}</strong> chose higher levels than <strong>{low.label}</strong>:{' '}
              {high.mean.toFixed(1)}% vs. {low.mean.toFixed(1)}% of maximum on average ({formatP(p)};
              n={high.n} vs. {low.n}).
            </li>
          ))}
        </ul>
      )}
      {differences.length > 0 && compared.length > 2 ? (
        <p>Any other pair of compared groups showed no significant difference.</p>
      ) : null}
      {excluded.length > 0 ? (
        <p>Not compared (fewer than {minParticipants} participants): {groupList(excluded)}.</p>
      ) : null}
    </>
  )
}

function SignificanceSummary({ significance, dimensionLabel }) {
  if (!significance) {
    return null
  }
  const { comparisons, minParticipants, alpha } = significance

  return (
    <section className="analytics-section">
      <h2 className="admin-detail-subtitle">Significant differences, by {dimensionLabel.toLowerCase()}</h2>
      {comparisons.map((comparison) => (
        <div key={`${comparison.collectionId}-${comparison.measure}`}>
          <h3 className="analytics-plot-title">
            {comparison.collectionLabel} · {MEASURE_LABELS[comparison.measure]}
          </h3>
          <ComparisonResult comparison={comparison} minParticipants={minParticipants} />
        </div>
      ))}
      <p className="home-lead analytics-hint">
        Each participant counts once, as their average level (% of each image&apos;s maximum). Groups
        are compared with Welch&apos;s t-test, Holm-corrected for multiple comparisons, and called
        significant at p &lt; {alpha}. No significant difference does not prove the groups are the same.
      </p>
    </section>
  )
}

export default SignificanceSummary
