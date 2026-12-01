using System.Text;

namespace Hub.Documents.Structure;

/// <summary>
/// Parses SLANet table HTML into a row x column cell matrix. Handles thead/tbody uniformly;
/// colspan/rowspan expansion is NOT implemented yet (merged cells are a known corpus gap).
/// </summary>
public static class TableHtmlMatrix
{
    public static List<List<string>> Parse(string html)
    {
        var rows = new List<List<string>>();
        var currentRow = new List<string>();
        var cellText = new StringBuilder();
        var inRow = false;
        var inCell = false;

        var i = 0;
        while (i < html.Length)
        {
            if (html[i] == '<')
            {
                var end = html.IndexOf('>', i);
                if (end < 0) break;
                var tag = html.Substring(i + 1, end - i - 1).Trim().TrimEnd('/');
                var closing = tag.StartsWith('/');
                var name = closing ? tag.Substring(1) : tag.Split(' ')[0];

                if (name == "tr")
                {
                    if (closing)
                    {
                        rows.Add(currentRow);
                        currentRow = new List<string>();
                        inRow = false;
                    }
                    else
                    {
                        inRow = true;
                    }
                }
                else if (name is "td" or "th")
                {
                    if (closing)
                    {
                        if (inRow)
                            currentRow.Add(cellText.ToString().Trim());
                        cellText.Clear();
                        inCell = false;
                    }
                    else
                    {
                        inCell = true;
                    }
                }
                i = end + 1;
            }
            else
            {
                if (inCell)
                {
                    var end = html.IndexOf('<', i);
                    if (end < 0) end = html.Length;
                    cellText.Append(html, i, end - i);
                    i = end;
                }
                else
                {
                    i++;
                }
            }
        }
        return rows;
    }
}
