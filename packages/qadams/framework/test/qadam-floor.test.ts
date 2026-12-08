import { describe, expect, it } from 'vitest'
import { createQadam } from '../src/lib/qadam'
import { MINIMUM_SUPPORTED_RELEASE_AFTER_LATEST_CONTEXT_VERSION } from '../src/lib/context/versioning'

const floorOf = (minimumSupportedRelease: string | undefined): string =>
    createQadam({
        displayName: 'Demo',
        logoUrl: 'https://example.com/logo.svg',
        authors: [],
        auth: undefined,
        actions: [],
        triggers: [],
        minimumSupportedRelease,
    }).metadata().minimumSupportedRelease as string

const CLAMP = MINIMUM_SUPPORTED_RELEASE_AFTER_LATEST_CONTEXT_VERSION

describe('minimumSupportedRelease (ADR-0008)', () => {
    it('keeps a release floor above the framework floor', () => {
        expect(floorOf('2.0.0')).toBe('2.0.0')
    })

    it('keeps a snapshot floor of the next release as declared', () => {
        expect(floorOf('2.0.0-main.2629')).toBe('2.0.0-main.2629')
    })

    it.each([
        ['nothing', undefined],
        ['a floor below the framework floor', '0.0.0'],
        ['a snapshot below the framework floor', '0.81.9-main.7'],
        ['a snapshot of the framework floor itself', `${CLAMP}-main.7`],
        ['a prerelease that is not a snapshot', '2.0.0-rc.1'],
        ['a range', '^2.0.0'],
        ['not a version', 'latest'],
    ])('raises %s to the framework floor', (_label, declared) => {
        expect(floorOf(declared)).toBe(CLAMP)
    })
})
