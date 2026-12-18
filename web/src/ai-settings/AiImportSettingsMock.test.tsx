// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { AiImportSettingsMock } from './AiImportSettingsMock'

afterEach(cleanup)
const sw = () => screen.getByRole('switch') as HTMLInputElement
const status = () => screen.getByTestId('ai-status').textContent

describe('AiImportSettingsMock', () => {
  it('shipped default: Off, Not eligible, Connect and Disconnect disabled with a reason', () => {
    render(<AiImportSettingsMock />)
    expect(status()).toBe('Not eligible')
    expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(false)
    expect((screen.getByRole('switch') as HTMLInputElement).disabled).toBe(true)
    const connect = screen.getByRole('button', { name: 'Connect OpenAI' })
    expect((connect as HTMLButtonElement).disabled).toBe(true)
    expect(document.getElementById(connect.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/unconfirmed/i)
    expect((screen.getByRole('button', { name: 'Disconnect' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByText(/synthetic demo/i)).toBeNull()
    expect(screen.getByText(/only the recipe text you submit/i).textContent).toMatch(/not available/i)
    expect(screen.queryByText(/uses your own approved/i)).toBeNull()
    const s = screen.getByRole('switch')
    expect(screen.getByRole('switch', { name: 'AI recipe import' })).toBe(s)
    expect(document.getElementById(s.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/stays off/i)
    expect(screen.getByRole('status').textContent).toMatch(/Not eligible/)
  })
  it('synthetic demo walks Not eligible → Not connected → Ready → Reconnect → disconnect, labelled honestly', () => {
    render(<AiImportSettingsMock syntheticDemo />)
    expect(screen.getByRole('note').textContent).toMatch(/not an approved live capability/i)
    fireEvent.click(screen.getByText('Demo: make eligible'))
    expect(status()).toBe('Not connected')
    fireEvent.click(screen.getByRole('button', { name: 'Connect OpenAI' }))
    expect(status()).toBe('Ready')
    expect(screen.getByText(/connected as c•••@example\.test/)).toBeTruthy()
    fireEvent.click(screen.getByRole('switch'))
    expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByText('Demo: revoke grant'))
    expect(status()).toBe('Reconnect')
    expect(sw().checked).toBe(false)
    expect(document.getElementById('ai-connect-reason')?.textContent).toMatch(/disconnect/i)
    expect(document.getElementById('ai-connect-reason')?.textContent).not.toMatch(/already connected/i)
    expect((screen.getByRole('button', { name: 'Disconnect' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByText('Demo: reconnect'))
    expect(status()).toBe('Ready')
    expect(sw().checked).toBe(false) // no silent resume
    fireEvent.click(screen.getByRole('switch'))
    fireEvent.click(screen.getByText('Demo: make ineligible'))
    expect(status()).toBe('Not eligible')
    expect(sw().checked).toBe(false)
    fireEvent.click(screen.getByText('Demo: make eligible'))
    expect(sw().checked).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }))
    expect(status()).toBe('Not connected')
    expect((screen.getByRole('switch') as HTMLInputElement).checked).toBe(false)
  })
})
