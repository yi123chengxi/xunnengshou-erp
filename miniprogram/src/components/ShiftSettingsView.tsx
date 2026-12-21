import { useState, useEffect } from 'react'
import { View, Text, Input, Picker, Switch, ScrollView } from '@tarojs/components'
import Taro from '@tarojs/taro'
import {
  getShifts, saveShifts, ShiftSetting,
} from '../services/api'

const SHIFT_TYPE: Record<string, { label: string; desc: string; color: string }> = {
  fixed: { label: '固定时间', desc: '统一上下班打卡', color: '#1677ff' },
  scheduled: { label: '排班打卡', desc: '按排班出勤', color: '#52c41a' },
  free: { label: '自由打卡', desc: '不固定时间', color: '#722ed1' },
}
const WEEKDAYS = [
  { v: 1, l: '一' }, { v: 2, l: '二' }, { v: 3, l: '三' }, { v: 4, l: '四' },
  { v: 5, l: '五' }, { v: 6, l: '六' }, { v: 0, l: '日' },
]

// —— 行内样式常量（小程序类选择器会压过行内，精细控件统一纯行内，浅色系）——
const PRIMARY_BTN = { height: 38, lineHeight: '38px', padding: '0 22px', fontSize: 15, color: '#ffffff', background: '#1677ff', borderRadius: 0, textAlign: 'center' as const, flexShrink: 0 }
const CARD = { background: '#ffffff', borderRadius: 0, padding: '14px 18px', marginTop: 8, boxShadow: '0 2px 8px rgba(31,39,51,0.04)' }
const MASK = { position: 'fixed' as const, left: 0, top: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.45)', zIndex: 1000 }
const SHEET = { position: 'fixed' as const, left: 0, right: 0, bottom: 0, background: '#ffffff', zIndex: 1001, boxSizing: 'border-box' as const, display: 'flex', flexDirection: 'column' as const }
/** 弹层高度按窗口实测计算：小程序 scroll-view 必须有明确 px 高度才能滚动，
 *  用 maxHeight 百分比 + flex:1 会被内容撑开，导致底部保存栏被顶出屏幕、内容无法滑动 */
const windowHeightPx = (() => { try { return Taro.getWindowInfo().windowHeight || 667 } catch { return 667 } })()
const SHEET_H = Math.round(windowHeightPx * 0.86)
const SCROLL_H = Math.max(120, SHEET_H - 124)
const LABEL = { flexShrink: 0, width: 92, fontSize: 14, color: '#4d6b8a', lineHeight: '38px' }
const INPUT = { flex: 1, height: 38, lineHeight: '38px', fontSize: 14, padding: '0 10px', background: '#ffffff', border: '1px solid #c9d4e3', borderRadius: 0, boxSizing: 'border-box' as const, marginBottom: 0 }
const ROW = { display: 'flex', alignItems: 'center', padding: '5px 0' }
const SECTION = { margin: '10px 0 4px', fontSize: 14, fontWeight: 600, color: '#1f2733', borderLeft: '3px solid #1677ff', paddingLeft: 8 }
const TAG = { fontSize: 13, lineHeight: '24px', padding: '0 10px', marginRight: 6, marginBottom: 6, borderRadius: 6, display: 'inline-block' as const }

/** 空班次工厂：与服务端 normalizeShiftSetting 字段口径一致 */
const makeEmptyShift = (): ShiftSetting => ({
  key: `shift_${Date.now()}`, name: '', shiftType: 'fixed',
  startTime: '08:00', endTime: '17:30', lateThreshold: 10, isCrossDay: false,
  breakStart: '12:00', breakEnd: '13:30', isDefault: false,
  assignedGroups: [], assignedUsers: [], restDays: [], holidays: [],
  clockInLocation: '', clockInAddress: '', punchRadius: 300, requirePhoto: false,
  overtimeEnabled: false, standardHours: 8, overtimeThreshold: 0,
  workdayOvertimeRate: 0, restDayOvertimeRate: 0, holidayOvertimeRate: 0, requiredHours: 8,
})

/**
 * 班次设置：与 Web 人事管理→班次设置同源（hr_shifts_<owner>，整表保存，跨端实时通知）。
 * 卡片列表展示班次名称/类型/上下班/打卡人员/休息日/加班/打卡位置；
 * 底部弹层完成新增/编辑（三类班次、迟到/跨天/午休、打卡人员、休息日假期、打卡范围拍照、加班费率）与删除。
 * 默认班次不可删除；手机改动保存后立即同步网页端。
 */
const ShiftSettingsView = ({ tick = 0 }: { tick?: number }) => {
  const [list, setList] = useState<ShiftSetting[]>([])
  const [groups, setGroups] = useState<{ name: string }[]>([])
  const [employees, setEmployees] = useState<{ username: string; displayName: string; group: string }[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [draft, setDraft] = useState<ShiftSetting | null>(null)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [locating, setLocating] = useState(false)

  const load = () => {
    setLoaded(false)
    getShifts()
      .then(d => { setList(d.list || []); setGroups(d.groups || []); setEmployees(d.employees || []); setFailed(false) })
      .catch(() => setFailed(true))
      .finally(() => setLoaded(true))
  }
  useEffect(() => { load() }, [tick])

  const upd = (patch: Partial<ShiftSetting>) => setDraft(d => d ? { ...d, ...patch } : d)

  const openAdd = () => { setEditing(false); setDraft(makeEmptyShift()) }
  const openEdit = (s: ShiftSetting) => { setEditing(true); setDraft({ ...s }) }

  /** 切换多选值（分组名 / 人员账号 / 休息日） */
  const toggle = (field: 'assignedGroups' | 'assignedUsers' | 'restDays', value: string | number) => {
    if (!draft) return
    const cur: any[] = (draft[field] as any[]) || []
    const next = cur.includes(value) ? cur.filter(x => x !== value) : [...cur, value]
    upd({ [field]: next } as any)
  }

  const toggleHoliday = (date: string) => {
    if (!draft) return
    const cur = draft.holidays || []
    upd({ holidays: cur.includes(date) ? cur.filter(x => x !== date) : [...cur, date].sort() })
  }

  /** 获取当前位置作为打卡中心点（wgs84 坐标系，与网页端/小程序打卡页同口径） */
  const locate = async () => {
    if (locating) return
    setLocating(true)
    try {
      const r = await Taro.getLocation({ type: 'wgs84', isHighAccuracy: true })
      upd({ punchLat: Number(r.latitude.toFixed(6)), punchLng: Number(r.longitude.toFixed(6)) })
      Taro.showToast({ title: '已填入当前位置坐标', icon: 'success' })
    } catch (e: any) {
      const msg = String(e?.errMsg || '')
      // 用户拒绝授权时引导去设置页打开，否则只提示失败
      if (/auth deny|authorize no response|permission denied|auth denied/i.test(msg)) {
        Taro.showModal({
          title: '需要位置权限',
          content: '请在设置中允许获取你的位置信息，才能定位打卡点。',
          confirmText: '去设置',
          success: async res => {
            if (res.confirm) {
              try { await Taro.openSetting() } catch { /* 用户取消或平台不支持 */ }
            }
          },
        })
      } else {
        Taro.showToast({ title: '定位失败，请检查定位服务或手动填写', icon: 'none' })
      }
    } finally { setLocating(false) }
  }

  /** 保存：校验名称 + 打卡人员重复分配（与网页端 handleSave 同口径），成功后整表提交 */
  const submit = async () => {
    if (!draft || busy) return
    if (!draft.name.trim()) { Taro.showToast({ title: '请输入班次名称', icon: 'none' }); return }
    // 直接冲突：分组/个人已在其他顶层班次中分配
    const others = list.filter(s => s.key !== draft.key && !s.parentId)
    const dupGroup = draft.assignedGroups.find(g => others.some(s => (s.assignedGroups || []).includes(g)))
    if (dupGroup) { Taro.showToast({ title: `分组「${dupGroup}」已在其他班次分配`, icon: 'none' }); return }
    const dupUser = draft.assignedUsers.find(u => others.some(s => (s.assignedUsers || []).includes(u)))
    if (dupUser) {
      const name = employees.find(e => e.username === dupUser)?.displayName || dupUser
      Taro.showToast({ title: `人员「${name}」已在其他班次分配`, icon: 'none' }); return
    }
    const saved: ShiftSetting = { ...draft, name: draft.name.trim() }
    const next = editing ? list.map(s => s.key === saved.key ? saved : s) : [...list, saved]
    setBusy(true)
    try {
      const res = await saveShifts(next)
      setList(res.list || next)
      setDraft(null)
      Taro.showToast({ title: editing ? '班次已更新' : '班次已添加', icon: 'success' })
    } catch (e: any) {
      Taro.showToast({ title: e?.message || '保存失败', icon: 'none' })
    } finally { setBusy(false) }
  }

  /** 删除：默认班次不可删，与网页端一致 */
  const remove = (s: ShiftSetting) => {
    if (s.isDefault) { Taro.showToast({ title: '默认班次不可删除', icon: 'none' }); return }
    Taro.showModal({
      title: '删除班次', content: `确定删除「${s.name}」吗？`, confirmColor: '#ff4d4f',
      success: async r => {
        if (!r.confirm) return
        const next = list.filter(x => x.key !== s.key)
        try {
          const res = await saveShifts(next)
          setList(res.list || next)
          Taro.showToast({ title: '班次已删除', icon: 'success' })
        } catch (e: any) { Taro.showToast({ title: e?.message || '删除失败', icon: 'none' }) }
      },
    })
  }

  const renderPersonnel = (s: ShiftSetting) => {
    const labels: string[] = (s.assignedGroups || []).map(g => g)
    ;(s.assignedUsers || []).forEach(u => labels.push(employees.find(e => e.username === u)?.displayName || u))
    return labels.length ? labels.join('、') : '未分配'
  }
  const renderRest = (s: ShiftSetting) => {
    const days = (s.restDays || []).map(d => WEEKDAYS.find(w => w.v === d)?.l).filter(Boolean)
    const parts: string[] = []
    if (days.length) parts.push(`周${days.join('、')}`)
    if ((s.holidays || []).length) parts.push(`${s.holidays.length}个假期`)
    return parts.length ? parts.join(' · ') : '未设置'
  }
  const renderOvertime = (s: ShiftSetting) => s.overtimeEnabled
    ? `标准${s.standardHours}h · 工作¥${s.workdayOvertimeRate}/h · 休息¥${s.restDayOvertimeRate}/h · 节日¥${s.holidayOvertimeRate}/h`
    : '未启用'

  return (
    <View style={{ padding: '12px 16px 40px', boxSizing: 'border-box' }}>
      <View style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 0 4px' }}>
        <Text style={{ fontSize: 15, color: '#4d6b8a' }}>共 {list.length} 个班次（与网页端同步）</Text>
        <View style={PRIMARY_BTN} onClick={openAdd}>＋ 新增班次</View>
      </View>

      {loaded && failed && <View className="empty">班次数据暂不可用（服务端部署后即可用）</View>}
      {loaded && !failed && list.length === 0 && <View className="empty">暂无班次，点「新增班次」创建</View>}

      {list.map(s => {
        const cfg = SHIFT_TYPE[s.shiftType] || SHIFT_TYPE.fixed
        return (
          <View key={s.key} style={CARD}>
            <View style={{ display: 'flex', alignItems: 'center' }}>
              <Text style={{ flex: 1, minWidth: 0, fontSize: 17, fontWeight: 600, color: '#1f2733' }}>{s.name}</Text>
              <Text style={{ fontSize: 12, color: '#fff', background: cfg.color, borderRadius: 6, padding: '2px 8px', flexShrink: 0 }}>{cfg.label}</Text>
              {s.isDefault && <Text style={{ fontSize: 12, color: '#1677ff', border: '1px solid #91caff', borderRadius: 6, padding: '1px 6px', marginLeft: 6 }}>默认</Text>}
            </View>
            <View style={{ display: 'flex', alignItems: 'center', marginTop: 6 }}>
              <Text style={{ fontSize: 14, color: '#5a6d85' }}>
                {s.shiftType === 'free' ? '自由打卡' : `${s.startTime || '--:--'} ~ ${s.endTime || '--:--'}`}
                {s.isCrossDay ? '（跨天）' : ''}
              </Text>
            </View>
            <View style={{ marginTop: 6, fontSize: 13, color: '#8a94a6', lineHeight: '20px' }}>
              <Text style={{ display: 'block' }}>打卡人员：{renderPersonnel(s)}</Text>
              <Text style={{ display: 'block' }}>休息日：{renderRest(s)}</Text>
              <Text style={{ display: 'block' }}>打卡地点：{s.clockInLocation || s.clockInAddress || '未设置'}</Text>
              <Text style={{ display: 'block' }}>加班规则：{renderOvertime(s)}</Text>
            </View>
            <View style={{ display: 'flex', marginTop: 10 }}>
              <View style={{ ...PRIMARY_BTN, flex: 1, background: '#f2f4f7', color: '#1f2733' }} onClick={() => openEdit(s)}>编辑</View>
              <View style={{ ...PRIMARY_BTN, flex: 1, marginLeft: 10, background: s.isDefault ? '#e5e6eb' : '#fff1f0', color: s.isDefault ? '#b0b4bd' : '#ff4d4f', border: s.isDefault ? 'none' : '1px solid #ffa39e', boxSizing: 'border-box' }} onClick={() => remove(s)}>删除</View>
            </View>
          </View>
        )
      })}

      {/* 新增/编辑弹层 */}
      {draft && (
        <View>
          <View style={MASK} onClick={() => setDraft(null)} />
          <View style={{ ...SHEET, height: `${SHEET_H}px` }}>
            <View style={{ display: 'flex', alignItems: 'center', padding: '14px 18px', borderBottom: '1px solid #f2f4f7', flexShrink: 0 }}>
              <Text style={{ flex: 1, fontSize: 16, fontWeight: 600 }}>{editing ? '编辑班次' : '新增班次'}</Text>
              <Text style={{ fontSize: 22, color: '#86909c' }} onClick={() => setDraft(null)}>×</Text>
            </View>
            <ScrollView scrollY style={{ height: `${SCROLL_H}px`, padding: '4px 18px', flexShrink: 0 }}>
              {/* 班次类型 */}
              <View style={SECTION}>班次类型</View>
              <View style={{ display: 'flex' }}>
                {(['fixed', 'scheduled', 'free'] as const).map(t => {
                  const sel = draft.shiftType === t
                  const c = SHIFT_TYPE[t].color
                  return (
                    <View key={t} onClick={() => upd({ shiftType: t })} style={{ flex: 1, marginRight: 8, padding: '10px 6px', textAlign: 'center', background: sel ? `${c}12` : '#fff', border: `2px solid ${sel ? c : '#d9d9d9'}`, borderRadius: 0, boxSizing: 'border-box' }}>
                      <Text style={{ display: 'block', fontSize: 14, fontWeight: 600, color: sel ? c : '#333' }}>{SHIFT_TYPE[t].label}</Text>
                      <Text style={{ display: 'block', fontSize: 11, color: '#999', marginTop: 2 }}>{SHIFT_TYPE[t].desc}</Text>
                    </View>
                  )
                })}
              </View>

              <View style={ROW}>
                <Text style={LABEL}>班次名称</Text>
                <Input style={INPUT} placeholder="如：白班、夜班" value={draft.name} onInput={e => upd({ name: e.detail.value })} />
              </View>

              {draft.shiftType !== 'scheduled' && (
                <>
                  <Picker mode='time' value={draft.startTime || '08:00'} onChange={e => upd({ startTime: e.detail.value })}>
                    <View style={ROW}><Text style={LABEL}>上班时间</Text><View style={{ ...INPUT, lineHeight: '38px', color: '#1f2733' }}>{draft.startTime || '请选择'}</View></View>
                  </Picker>
                  <Picker mode='time' value={draft.endTime || '17:30'} onChange={e => upd({ endTime: e.detail.value })}>
                    <View style={ROW}><Text style={LABEL}>下班时间</Text><View style={{ ...INPUT, lineHeight: '38px', color: '#1f2733' }}>{draft.endTime || '请选择'}</View></View>
                  </Picker>
                </>
              )}
              {draft.shiftType === 'scheduled' && (
                <View style={{ fontSize: 12, color: '#1677ff', background: '#e6f4ff', padding: '8px 10px', margin: '6px 0' }}>
                  排班班次的上下班时间由网页端排班表按日设置，此处可留空。
                </View>
              )}

              {draft.shiftType === 'fixed' && (
                <>
                  <Picker mode='time' value={draft.breakStart || '12:00'} onChange={e => upd({ breakStart: e.detail.value })}>
                    <View style={ROW}><Text style={LABEL}>午休开始</Text><View style={{ ...INPUT, lineHeight: '38px', color: '#1f2733' }}>{draft.breakStart || '未设置'}</View></View>
                  </Picker>
                  <Picker mode='time' value={draft.breakEnd || '13:30'} onChange={e => upd({ breakEnd: e.detail.value })}>
                    <View style={ROW}><Text style={LABEL}>午休结束</Text><View style={{ ...INPUT, lineHeight: '38px', color: '#1f2733' }}>{draft.breakEnd || '未设置'}</View></View>
                  </Picker>
                  <View style={ROW}>
                    <Text style={LABEL}>迟到容忍(分)</Text>
                    <Input style={INPUT} type='number' value={String(draft.lateThreshold)} onInput={e => upd({ lateThreshold: Number(e.detail.value) || 0 })} />
                  </View>
                  <View style={ROW}>
                    <Text style={LABEL}>是否跨天</Text>
                    <Switch checked={!!draft.isCrossDay} color='#1677ff' onChange={e => upd({ isCrossDay: e.detail.value })} />
                  </View>
                </>
              )}
              {draft.shiftType === 'free' && (
                <View style={ROW}>
                  <Text style={LABEL}>上班时长(时)</Text>
                  <Input style={INPUT} type='digit' value={String(draft.requiredHours)} onInput={e => upd({ requiredHours: Number(e.detail.value) || 0 })} />
                </View>
              )}

              {/* 打卡人员 */}
              <View style={SECTION}>打卡人员</View>
              <View style={{ fontSize: 12, color: '#8a94a6', margin: '4px 0' }}>按分组（组内全部人员）</View>
              <View style={{ display: 'flex', flexWrap: 'wrap' }}>
                {groups.length === 0 && <Text style={{ fontSize: 12, color: '#bbb' }}>暂无分组（网页端账号管理维护）</Text>}
                {groups.map(g => {
                  const sel = draft.assignedGroups.includes(g.name)
                  return <Text key={g.name} onClick={() => toggle('assignedGroups', g.name)} style={{ ...TAG, background: sel ? '#e6f4ff' : '#f5f6f8', color: sel ? '#1677ff' : '#5a6d85', border: `1px solid ${sel ? '#91caff' : '#e5e6eb'}` }}>{g.name}</Text>
                })}
              </View>
              <View style={{ fontSize: 12, color: '#8a94a6', margin: '6px 0 4px' }}>按个人</View>
              <View style={{ display: 'flex', flexWrap: 'wrap' }}>
                {employees.length === 0 && <Text style={{ fontSize: 12, color: '#bbb' }}>暂无人员（网页端账号管理维护）</Text>}
                {employees.map(e => {
                  const sel = draft.assignedUsers.includes(e.username)
                  return <Text key={e.username} onClick={() => toggle('assignedUsers', e.username)} style={{ ...TAG, background: sel ? '#f6ffed' : '#f5f6f8', color: sel ? '#52c41a' : '#5a6d85', border: `1px solid ${sel ? '#b7eb8f' : '#e5e6eb'}` }}>{e.displayName}</Text>
                })}
              </View>

              {/* 休息日与假期 */}
              <View style={SECTION}>休息日与假期</View>
              <View style={{ fontSize: 12, color: '#8a94a6', margin: '4px 0' }}>固定休息日</View>
              <View style={{ display: 'flex', flexWrap: 'wrap' }}>
                {WEEKDAYS.map(w => {
                  const sel = draft.restDays.includes(w.v)
                  return <Text key={w.v} onClick={() => toggle('restDays', w.v)} style={{ ...TAG, width: 34, textAlign: 'center', background: sel ? '#fff7e6' : '#f5f6f8', color: sel ? '#fa8c16' : '#5a6d85', border: `1px solid ${sel ? '#ffd591' : '#e5e6eb'}` }}>周{w.l}</Text>
                })}
              </View>
              <View style={{ fontSize: 12, color: '#8a94a6', margin: '6px 0 4px' }}>放假日期</View>
              <View style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center' }}>
                {(draft.holidays || []).map(d => (
                  <Text key={d} onClick={() => toggleHoliday(d)} style={{ ...TAG, background: '#fff1f0', color: '#ff4d4f', border: '1px solid #ffa39e' }}>{d} ×</Text>
                ))}
                <Picker mode='date' value={new Date().toISOString().slice(0, 10)} onChange={e => toggleHoliday(e.detail.value)}>
                  <Text style={{ ...TAG, background: '#e6f4ff', color: '#1677ff', border: '1px solid #91caff' }}>＋ 添加日期</Text>
                </Picker>
              </View>

              {/* 打卡位置与范围 */}
              <View style={SECTION}>打卡位置与范围</View>
              <View style={ROW}>
                <Text style={LABEL}>地点名称</Text>
                <Input style={INPUT} placeholder="如：公司办公室" value={draft.clockInLocation} onInput={e => upd({ clockInLocation: e.detail.value })} />
              </View>
              <View style={ROW}>
                <Text style={LABEL}>详细地址</Text>
                <Input style={INPUT} placeholder="街道门牌" value={draft.clockInAddress} onInput={e => upd({ clockInAddress: e.detail.value })} />
              </View>
              <View style={ROW}>
                <Text style={LABEL}>打卡半径(m)</Text>
                <Input style={INPUT} type='number' value={String(draft.punchRadius)} onInput={e => upd({ punchRadius: Number(e.detail.value) || 300 })} />
              </View>
              <View style={ROW}>
                <Text style={LABEL}>打卡需拍照</Text>
                <Switch checked={!!draft.requirePhoto} color='#1677ff' onChange={e => upd({ requirePhoto: e.detail.value })} />
              </View>
              {/* 打卡中心坐标：小程序可直接定位获取，也支持手动填写（与网页端同口径） */}
              <View style={{ display: 'flex', alignItems: 'center', margin: '8px 0 4px' }}>
                <Text style={LABEL}>打卡中心坐标</Text>
                <View
                  onClick={locate}
                  style={{ flex: 1, height: 38, lineHeight: '38px', textAlign: 'center', fontSize: 14, color: '#fff', background: locating ? '#8ab4f0' : '#1677ff', boxSizing: 'border-box' }}
                >
                  {locating ? '定位中…' : '📍 获取当前位置'}
                </View>
              </View>
              <View style={ROW}>
                <Text style={LABEL}>纬度 / 经度</Text>
                <Input style={{ ...INPUT, marginRight: 6 }} type='digit' placeholder='纬度' value={draft.punchLat != null ? String(draft.punchLat) : ''} onInput={e => upd({ punchLat: e.detail.value ? Number(e.detail.value) : undefined })} />
                <Input style={INPUT} type='digit' placeholder='经度' value={draft.punchLng != null ? String(draft.punchLng) : ''} onInput={e => upd({ punchLng: e.detail.value ? Number(e.detail.value) : undefined })} />
              </View>
              <View style={{ fontSize: 12, color: '#8a94a6', margin: '2px 0 6px' }}>
                {(draft.punchLat != null || draft.punchLng != null)
                  ? `当前打卡中心：${draft.punchLat ?? '—'}, ${draft.punchLng ?? '—'}；员工需在 ${draft.punchRadius || 300} 米内打卡。`
                  : '未设置坐标则任意地点可打卡；可点上方按钮定位，或手动填写经纬度（wgs84）。'}
              </View>

              {/* 加班规则 */}
              <View style={SECTION}>加班规则</View>
              <View style={ROW}>
                <Text style={LABEL}>启用加班计费</Text>
                <Switch checked={!!draft.overtimeEnabled} color='#1677ff' onChange={e => upd({ overtimeEnabled: e.detail.value })} />
              </View>
              {draft.overtimeEnabled && (
                <>
                  <View style={ROW}>
                    <Text style={LABEL}>标准工时(h)</Text>
                    <Input style={INPUT} type='digit' value={String(draft.standardHours)} onInput={e => upd({ standardHours: Number(e.detail.value) || 0 })} />
                  </View>
                  <View style={ROW}>
                    <Text style={LABEL}>工作日¥/h</Text>
                    <Input style={INPUT} type='digit' value={String(draft.workdayOvertimeRate)} onInput={e => upd({ workdayOvertimeRate: Number(e.detail.value) || 0 })} />
                  </View>
                  <View style={ROW}>
                    <Text style={LABEL}>休息日¥/h</Text>
                    <Input style={INPUT} type='digit' value={String(draft.restDayOvertimeRate)} onInput={e => upd({ restDayOvertimeRate: Number(e.detail.value) || 0 })} />
                  </View>
                  <View style={ROW}>
                    <Text style={LABEL}>节假日¥/h</Text>
                    <Input style={INPUT} type='digit' value={String(draft.holidayOvertimeRate)} onInput={e => upd({ holidayOvertimeRate: Number(e.detail.value) || 0 })} />
                  </View>
                </>
              )}
              <View style={{ height: 24 }} />
            </ScrollView>
            <View style={{ display: 'flex', padding: '10px 18px 18px', borderTop: '1px solid #f2f4f7', flexShrink: 0 }}>
              <View style={{ ...PRIMARY_BTN, flex: 1, background: '#f2f4f7', color: '#1f2733' }} onClick={() => setDraft(null)}>取消</View>
              <View style={{ ...PRIMARY_BTN, flex: 1, marginLeft: 12, background: busy ? '#8ab4f0' : '#1677ff' }} onClick={submit}>{busy ? '保存中…' : '保存'}</View>
            </View>
          </View>
        </View>
      )}
    </View>
  )
}

export default ShiftSettingsView
