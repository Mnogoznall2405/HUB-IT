import { useMemo } from 'react';
import {
  Box,
  Paper,
  Stack,
  Typography,
} from '@mui/material';
import Groups2OutlinedIcon from '@mui/icons-material/Groups2Outlined';
import { SITE_TEAM_ROLES, formatConstructionDate, roleLabel, projectTitle } from './constructionShared';
import { ConstructionContactCard } from './ConstructionUiBits';
import ConstructionPersonLink from './ConstructionPersonLink';


export function ConstructionTeamStructure({
  team = [],
  history = [],
  detailed = false,
  projects = [],
}) {
  const byRole = useMemo(() => new Map(team.map((member) => [member.role_key, member])), [team]);
  const objectHistory = useMemo(
    () => history.filter((member) => !member.group_ref || projects.some(g => g.group_ref === member.group_ref)),
    [history, projects],
  );
  return (
    <Stack spacing={2}>
      <Box component="section" aria-labelledby="object-team-title">
        <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1.25 }}>
          <Groups2OutlinedIcon sx={{ color: 'text.secondary' }} />
          <Box>
            <Typography id="object-team-title" component="h2" variant="h6" fontWeight={600}>Команда площадки</Typography>
            <Typography variant="body2" color="text.secondary">
              Общая команда для всех проектов
            </Typography>
          </Box>
        </Stack>
        <Box
          component="ol"
          sx={{
            display: 'grid',
            gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'repeat(2, minmax(0, 1fr))', xl: 'repeat(4, minmax(0, 1fr))' },
            gap: 1.25,
            m: 0,
            p: 0,
            listStyle: 'none',
          }}
        >
          {SITE_TEAM_ROLES.map((role) => {
            const member = byRole.get(role.key);
            return (
              <Paper
                component="li"
                key={role.key}
                variant="outlined"
                sx={{
                  minWidth: 0,
                  p: 1.5,
                  boxShadow: 'none',
                  borderStyle: member ? 'solid' : 'dashed',
                  bgcolor: member ? 'background.paper' : 'action.hover',
                }}
              >
                <Typography variant="caption" color="text.secondary" fontWeight={600} sx={{ display: 'block', mb: 0.75, lineHeight: 1.4 }}>{role.label}</Typography>
                <Typography variant="subtitle1" fontWeight={600} sx={{ overflowWrap: 'anywhere' }}>
                  <ConstructionPersonLink member={member} />
                </Typography>
                <Typography variant="body2" color="text.secondary" sx={{ overflowWrap: 'anywhere' }}>
                  {member ? [member.position, member.department].filter(Boolean).join(' · ') || role.hint : role.hint}
                </Typography>
                {detailed && member?.employee_code ? (
                  <Typography variant="caption" color="text.secondary">Код ЗУП: {member.employee_code}</Typography>
                ) : null}
              </Paper>
            );
          })}
        </Box>
      </Box>

      {projects.length > 1 && (
        <Box component="section" aria-label="ГИПы проектов">
          <Typography component="h2" variant="h6" fontWeight={600} sx={{ mb: 1 }}>Главные инженеры проектов</Typography>
          {projects.map(group => (
            <Box key={group.group_ref} sx={{
              display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '1fr 1fr' },
              gap: { xs: 0.25, sm: 2 }, py: 1, borderTop: '1px solid', borderColor: 'divider', overflowWrap: 'anywhere',
            }}>
              <Typography variant="body2">{projectTitle(group)}</Typography>
              <ProjectEngineer group={group} />
            </Box>
          ))}
        </Box>
      )}
      {detailed ? (
        <Paper component="section" variant="outlined" sx={{ p: { xs: 1.5, sm: 2 }, boxShadow: 'none' }}>
          <Typography component="h2" variant="h6" fontWeight={600}>История назначений</Typography>
          {objectHistory.length ? (
            <Box component="ol" sx={{ m: 0, mt: 1, pl: 2.5 }}>
              {objectHistory.map((member, index) => (
                <Box component="li" key={`${member.role_key}-${member.employee_code}-${member.valid_from}-${index}`} sx={{ mb: 1 }}>
                  <Typography variant="body2" fontWeight={750}>
                    {member.group_ref && projectTitle(projects.find(g => g.group_ref === member.group_ref)) + ' · '}
                    {roleLabel(member.role_key)}: <ConstructionPersonLink member={member} />
                  </Typography>
                  <Typography variant="caption" color="text.secondary">
                    {formatConstructionDate(member.valid_from)} — {member.valid_to ? formatConstructionDate(member.valid_to) : 'по настоящее время'}
                  </Typography>
                </Box>
              ))}
            </Box>
          ) : <Typography color="text.secondary" sx={{ mt: 1 }}>Изменений назначений пока нет.</Typography>}
        </Paper>
      ) : null}
    </Stack>
  );
}


export function ConstructionCompactTeam({ objectTeam = [] }) {
  const byRole = useMemo(() => new Map(objectTeam.map((member) => [member.role_key, member])), [objectTeam]);
  return (
    <Box
      component="section"
      aria-label="Команда площадки"
      sx={{
        display: 'grid',
        gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))', xl: 'repeat(4, minmax(0, 1fr))' },
        gap: 0.75,
      }}
    >
      {SITE_TEAM_ROLES.map((role) => (
        <ConstructionContactCard
          compact
          key={role.key}
          title={role.label}
          member={byRole.get(role.key)}
          description={role.hint}
          icon={<Groups2OutlinedIcon fontSize="small" />}
        />
      ))}
    </Box>
  );
}

export function ProjectEngineer({ group, plain = false }) {
  const engineer = group.chief_engineer;
  return (
    <Stack direction="row" useFlexGap flexWrap="wrap" alignItems="center" gap={0.75} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
      {group.handed_over && (
        <Typography variant="caption" fontWeight={700} color="success.main">Сдан</Typography>
      )}
      {engineer ? (
        <>
          <Typography variant="caption" color="text.secondary">ГИП</Typography>
          <Typography component="div" variant="body2" fontWeight={600}>
            {plain ? engineer.full_name : <ConstructionPersonLink member={engineer} />}
          </Typography>
        </>
      ) : !group.handed_over && <Typography variant="body2" color="text.secondary">ГИП не назначен</Typography>}
    </Stack>
  );
}
