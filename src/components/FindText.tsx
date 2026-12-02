import React, { useContext } from 'react'
import { Text } from 'ink'
import { theme } from '../shared/theme'
import { FindContext, splitHits } from '../shared/transcriptFind'

// Lights up what ctrl+f found: inside the transcript every hit is bright blue,
// and the hits of the entry jumped to sit on the selection colour, the way a
// selected row does. Outside a search these render plain text.

export interface FindSeg {
  text: string
  color?: string
  bold?: boolean
  italic?: boolean
}

/** Parts of one line, lit up where the search matches across them. */
export const FindSegs: React.FC<{ segs: FindSeg[] }> = ({ segs }) => {
  const mark = useContext(FindContext)
  const parts = mark?.query ? splitHits(segs, mark.query) : segs.map((s) => ({ ...s, hit: false }))
  return (
    <>
      {parts.map((p, i) =>
        p.hit ? (
          mark!.current ? (
            <Text key={i} backgroundColor={theme.primaryDeep} color={theme.primaryPale} bold italic={p.italic}>{p.text}</Text>
          ) : (
            <Text key={i} color={theme.primaryBright} bold underline italic={p.italic}>{p.text}</Text>
          )
        ) : (
          <Text key={i} color={p.color} bold={p.bold} italic={p.italic}>{p.text}</Text>
        ),
      )}
    </>
  )
}

/** One run of text in one colour, lit up where the search matches. */
export const FindText: React.FC<FindSeg> = (seg) => <FindSegs segs={[seg]} />
